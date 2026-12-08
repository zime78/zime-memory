/**
 * CLI 입력 처리 유틸리티
 * stdin/파일/literal JSON 입력을 읽어 도구 인자로 변환한다.
 * 종료 직전 출력을 끝까지 내보내는 writeStdout(쓰기 오류는 EPIPE 만 허용)·writeStderr(쓰기 오류 무시)도 함께 둔다.
 */

import { readFile } from "node:fs/promises";

/**
 * stdout 쓰기 실패 — 읽는 쪽 조기 종료(EPIPE)를 뺀 모든 쓰기 오류(ENOSPC·EIO 등).
 * 출력이 불완전한데 exit 0 으로 끝나지 않도록, 호출자는 message(한국어 안내)를 stderr 에 쓰고
 * exit 1(HandlerError)로 종료한다 — 도구 명령은 adapter 의 catch, queue 명령은 main.ts 의 catch 가 처리한다.
 */
export class StdoutWriteError extends Error {
  /** 원인 오류 코드 (예: "ENOSPC", "EIO") — 코드가 없는 오류면 undefined */
  public readonly code?: string;

  /**
   * @param cause - 스트림이 write 콜백 또는 'error' 이벤트로 보고한 원인 오류
   */
  constructor(cause: Error) {
    const code = (cause as NodeJS.ErrnoException).code;
    super(
      `stdout 쓰기 실패${code ? `(${code})` : ""} — 출력이 끝까지 기록되지 않았을 수 있습니다: ${cause.message}`,
      { cause },
    );
    this.name = "StdoutWriteError";
    this.code = code;
  }
}

/**
 * 스트림에 문자열을 쓰고 쓰기 결과(write 콜백 또는 'error' 이벤트 중 먼저 온 쪽)를 기다린다 —
 * writeStdout·writeStderr 공통. reject 하지 않고 결과 오류를 값으로 돌려준다.
 *
 * 'error' 리스너 수명:
 *  - 쓰기 성공 — write 콜백에서 리스너를 뗀다. 남겨 두면 호출마다 리스너가 쌓여
 *    (MaxListenersExceededWarning) 이미 끝난 Promise 의 판정 함수가 이후 오류까지 붙잡는다.
 *  - 쓰기 실패 — 리스너를 남겨 둔다. 스트림은 write 콜백 뒤 nextTick 에 'error' 를 내보내므로
 *    흡수하지 않으면 처리되지 않은 'error' 로 프로세스가 죽는다 (once 라 이벤트를 받으면 스스로 떨어진다).
 *
 * @param text - 출력할 문자열
 * @param stream - 쓸 대상 스트림
 * @returns 쓰기 성공이면 null, 실패면 원인 오류로 resolve 되는 Promise
 */
function writeAndWait(text: string, stream: NodeJS.WritableStream): Promise<Error | null> {
  return new Promise((resolve) => {
    const onError = (err: Error): void => resolve(err);
    stream.once("error", onError);
    stream.write(text, (err?: Error | null) => {
      if (!err) stream.removeListener("error", onError);
      resolve(err ?? null);
    });
  });
}

/**
 * stdout 에 문자열을 쓰고, 쓰기가 끝날 때(write 콜백)까지 기다린다.
 * macOS 등에서 파이프 stdout 은 비동기 쓰기라 write 직후 process.exit 하면
 * 파이프 버퍼(64KiB)를 넘는 나머지가 버려진다 — 호출자는 이 Promise 를 await 한 뒤 종료한다.
 * 성공한 쓰기는 'error' 리스너를 남기지 않는다(writeAndWait) — 여러 번 호출해도 리스너가 쌓이지 않는다.
 *
 * 쓰기 오류 처리:
 *  - EPIPE(읽는 쪽이 먼저 닫힘, 예: `| head`)만 허용한다 — 더 쓸 곳이 없을 뿐이므로 resolve 해
 *    호출자가 원래 의도한 종료 코드로 끝나게 한다.
 *  - 그 외(ENOSPC·EIO 등, 예: 디스크가 가득 찬 `export > file`)는 StdoutWriteError 로 reject 한다 —
 *    출력이 잘렸는데 exit 0 으로 끝나지 않도록 호출자가 stderr 안내 후 exit 1 로 종료한다.
 *
 * @param text - 출력할 문자열 (개행은 호출자가 포함한다)
 * @param stream - 쓸 대상 스트림 (기본 process.stdout — 테스트는 가짜 Writable 을 주입한다)
 * @returns 쓰기 완료 또는 EPIPE 시 resolve, 그 외 쓰기 오류 시 StdoutWriteError 로 reject 되는 Promise
 */
export async function writeStdout(
  text: string,
  stream: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const err = await writeAndWait(text, stream);
  if (err && (err as NodeJS.ErrnoException).code !== "EPIPE") {
    throw new StdoutWriteError(err);
  }
}

/**
 * stderr 에 문자열을 쓰고, 쓰기가 끝날 때(write 콜백)까지 기다린다.
 * 파이프 stderr 도 stdout 과 같이 비동기 쓰기라 write 직후 process.exit 하면 64KiB 를 넘는 나머지가
 * 버려진다 — 긴 오류 사유를 쓰고 곧바로 종료하는 호출자는 이 Promise 를 await 한 뒤 종료한다.
 *
 * 쓰기 오류는 EPIPE 를 포함해 모두 무시하고 resolve 한다 — stderr 는 진단 채널이라 여기서 실패해도
 * 알릴 곳이 없고, 호출자가 의도한 종료 코드(예: 에러 응답의 1/3)를 바꾸면 안 되기 때문이다.
 *
 * @param text - 출력할 문자열 (개행은 호출자가 포함한다)
 * @param stream - 쓸 대상 스트림 (기본 process.stderr — 테스트는 가짜 Writable 을 주입한다)
 * @returns 쓰기 완료 또는 쓰기 오류 시 resolve 되는 Promise (reject 하지 않는다)
 */
export async function writeStderr(
  text: string,
  stream: NodeJS.WritableStream = process.stderr,
): Promise<void> {
  await writeAndWait(text, stream);
}

/**
 * kebab-case / snake_case 키를 camelCase로 변환한다.
 * 예: "parent-id" → "parentId", "related_ids" → "relatedIds"
 */
function toCamelCase(key: string): string {
  return key.replace(/[-_]([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

/**
 * JSON 입력의 kebab-case / snake_case 키를 camelCase로 정규화한다.
 * 사용자가 --parent-id (CLI) 와 동일한 패턴을 JSON 에도 쓸 수 있도록 한다.
 *
 * 변환 규칙:
 *  - parent-id     → parentId
 *  - related_ids   → relatedIds
 *  - secret-type   → secretType
 *  - 이미 camelCase 인 키는 그대로
 *  - 중첩 객체/배열은 재귀 적용
 *  - 키 충돌 시 (예: 둘 다 존재) camelCase 가 우선, kebab/snake 는 무시 + warn 로그
 *
 * 깊이 제한: 16 (악성 입력 방어)
 */
export function normalizeJsonKeys<T = unknown>(input: T, depth = 0): T {
  if (depth > 16) return input;
  if (Array.isArray(input)) {
    return input.map((item) => normalizeJsonKeys(item, depth + 1)) as unknown as T;
  }
  if (input !== null && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      const camel = toCamelCase(key);
      if (camel !== key && Object.prototype.hasOwnProperty.call(obj, camel)) {
        // 충돌: camelCase 키가 이미 존재 → kebab/snake 무시 + warn
        console.warn(
          `[normalizeJsonKeys] 키 충돌: "${key}" → "${camel}" 이미 존재. camelCase 값 우선 사용.`,
        );
        continue;
      }
      result[camel] = normalizeJsonKeys(obj[key], depth + 1);
    }
    return result as unknown as T;
  }
  return input;
}

/**
 * stdin이 파이프로 연결된 경우 전체를 읽어 JSON으로 파싱한다.
 * TTY 환경이면 null 을 반환한다.
 *
 * @returns 파싱된 객체 또는 null
 */
export async function readStdinJSON(): Promise<unknown | null> {
  if (process.stdin.isTTY) return null;

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) return null;
  try {
    return normalizeJsonKeys(JSON.parse(raw));
  } catch (err) {
    throw new Error(
      `stdin JSON parse 실패: ${(err as Error).message}`,
    );
  }
}

/**
 * `--json` 인자 값을 해석한다.
 * - `"@path/to/file.json"` → 파일 읽기 + parse
 * - `"-"` → stdin 에서 읽기 + parse
 * - 그 외 → literal JSON parse
 *
 * @param raw - 사용자가 전달한 원본 문자열
 * @returns 파싱된 JSON 값
 */
export async function parseJsonArg(raw: string): Promise<unknown> {
  if (raw === "-") {
    const stdin = await readStdinJSON();
    if (stdin === null) {
      throw new Error("--json - 지정됐지만 stdin 이 비어있음");
    }
    return stdin;
  }
  if (raw.startsWith("@")) {
    const path = raw.slice(1);
    // BOM 및 선후행 공백·개행을 제거 — 편집기 저장 시 붙는 trailing newline / UTF-8 BOM 대응
    const content = (await readFile(path, "utf8"))
      .replace(/^﻿/, "")
      .trim();
    try {
      return normalizeJsonKeys(JSON.parse(content));
    } catch (err) {
      throw new Error(
        `${path} JSON parse 실패: ${(err as Error).message}`,
      );
    }
  }
  try {
    // literal 도 동일하게 trim 처리 — shell 치환 과정에서 붙을 수 있는 공백 흡수
    return normalizeJsonKeys(JSON.parse(raw.replace(/^﻿/, "").trim()));
  } catch (err) {
    throw new Error(
      `--json literal parse 실패: ${(err as Error).message}`,
    );
  }
}

/**
 * 입력 소스를 우선순위에 따라 얕게 병합한다.
 * 우선순위 (높음 → 낮음): cliFlags > jsonInput > stdinInput > positional
 *
 * @param cliFlags - commander 가 수집한 옵션 (--key value)
 * @param jsonInput - --json 으로 전달된 객체 (없으면 null)
 * @param stdinInput - 자동 감지된 stdin JSON (없으면 null)
 * @param positional - positional argument 로 캡처된 키-값 (예: id)
 * @returns 병합된 단일 객체
 */
export function mergeInputs(
  cliFlags: Record<string, unknown>,
  jsonInput: unknown | null,
  stdinInput: unknown | null,
  positional: Record<string, unknown>,
): Record<string, unknown> {
  const toObj = (v: unknown): Record<string, unknown> => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
    return {};
  };

  return {
    ...positional,
    ...toObj(stdinInput),
    ...toObj(jsonInput),
    ...cliFlags,
  };
}
