/**
 * remoteClient — mac mini API thin client
 *
 * mac mini 의 `zime-memory-api` Docker 컨테이너에 HTTP POST 로 도구를 호출한다.
 * 22 개 도구 모두 `POST /tools/:name` 단일 엔드포인트로 노출되어 있다.
 *
 * 활성화 조건:
 *   - ZIME_REMOTE=true (env) 또는 setRemoteForceOn(true) 호출
 *   - ZIME_API_URL 설정
 *   - ZIME_API_KEY 설정
 *   - setRemoteForceOff(true) 호출되지 않음
 *
 * fail-fast 정책 (P2-4):
 *   - 원격 모드 요청(ZIME_REMOTE=true 또는 --remote)인데 ZIME_API_URL / ZIME_API_KEY
 *     일부가 누락되면 **로컬 폴백 없이** 명시적 에러 출력 후 exit 2 로 즉시 종료한다.
 *   - "노트북은 강제 원격, mac mini 단일 소스" 설계 보호 목적 — env 손상 시 로컬 빈 DB
 *     조회(데이터 소실 오인)나 로컬 오저장을 차단한다.
 *   - 로컬 백엔드 사용은 `--no-remote` 플래그 또는 `unset ZIME_REMOTE` 로만 가능하며,
 *     mac mini 데이터와 분리되므로 진단 전용으로만 안내한다.
 *
 * 보안:
 *   - http:// 는 127.0.0.1 / localhost 호스트만 허용
 *   - ZIME_API_KEY 는 어떤 로그에도 출력되지 않는다
 */

import { ExitCode, classifyConnectionError } from "./exitCodes.js";
import type { ToolResponse } from "../utils/response.js";

// ─── 모듈 레벨 상태 ──────────────────────────────────────────────────────────

/** 강제 ON 상태 (`--remote` 플래그 처리용) */
let _forceOn = false;
/** 강제 OFF 상태 (`--no-remote` 플래그 처리용) */
let _forceOff = false;

// ─── 허용 http 호스트 목록 ──────────────────────────────────────────────────

/** http:// URL 에서 허용하는 호스트 목록 */
export const ALLOWED_HTTP_HOSTS = new Set(["127.0.0.1", "localhost"]);

/**
 * 원격 API 호출 실패 메시지에 덧붙이는 복구 안내문.
 * 직결(SSH) 모드는 퇴역한 구조라 안내하지 않는다 — API 도달성 점검을 먼저 안내하고,
 * `--no-remote` 는 로컬 백엔드를 쓰는 임시 진단 용도로만 언급한다.
 * 연결 계열 실패(종료 코드 3 — 네트워크·timeout·HTTP 502/503/504·백엔드 연결 실패로 판정된
 * HTTP 500 handler_threw)에만 붙인다. API 가 정상 응답한 400/401/403/413·404 등에 붙이면
 * 입력·자격 증명 문제를 도달성 문제로 오진하게 하므로 그때는 서버 본문만 남긴다.
 * ⚠️ classifyConnectionError 키워드(qdrant·minio·fetch failed 등)를 넣지 않는다 —
 * 넣으면 모든 원격 실패가 연결 실패(exit 3)로 오분류된다.
 */
export const REMOTE_FAILURE_HINT =
  `원격 API 호출이 실패했습니다. 다음을 확인하세요:\n` +
  `  1) ZIME_API_URL 도달성 — SSH 터널(127.0.0.1:7330) 상주 여부 또는 HTTPS 프록시 상태\n` +
  `  2) 연결 점검: zime-memory --remote --json stats\n` +
  `  ※ --no-remote 는 로컬 백엔드로 전환되므로 일시적인 진단에만 사용하세요 (원격 데이터와 분리됨).`;

// ─── 타입 정의 ───────────────────────────────────────────────────────────────

/**
 * 원격 호출 실패 종류 — 종료 코드 결정(remoteCallExitCode)에 쓴다.
 * - http: 서버가 응답했지만 비정상(4xx/5xx) 이거나 2xx 본문이 JSON 이 아님
 * - network: 연결 거부·DNS 실패 등 요청이 서버에 닿지 못함
 * - timeout: ZIME_API_TIMEOUT_MS 초과로 AbortController 가 요청을 중단함
 * - config: ZIME_API_URL/KEY 누락·잘못된 URL·transport 보안 정책 위반 (요청 전 설정 오류)
 */
export type RemoteCallErrorKind = "http" | "network" | "timeout" | "config";

/**
 * HTTP 오류 응답의 JSON 본문에서 읽은 서버 오류 정보.
 * src/api/routes/tools.ts 의 `{ error, reason, message }` 형식 중 종료 코드 판정에 쓰는 두 필드만 담는다.
 */
export interface RemoteServerError {
  /** 서버 오류 사유 (예: "handler_threw", "schema_validation") — 문자열이 아니면 undefined */
  reason?: string;
  /** 서버 오류 메시지 (예: 핸들러가 던진 에러 메시지) — 문자열이 아니면 undefined */
  message?: string;
}

/**
 * API 모드에서 도구 호출 실패 시 throw 되는 에러.
 * 호출자가 catch 해서 stderr 메시지를 출력하고 kind/statusCode/serverError 로 종료 코드를 정한다.
 */
export class RemoteCallError extends Error {
  /** HTTP 응답 상태 코드 (네트워크 실패 시 undefined) */
  public readonly statusCode?: number;
  /** 실패한 도구 이름 */
  public readonly toolName?: string;
  /** 실패 종류 — 미지정 시 statusCode 가 있으면 "http", 없으면 "network" */
  public readonly kind: RemoteCallErrorKind;
  /** HTTP 오류 본문이 JSON 객체일 때의 서버 오류 정보 (본문이 없거나 JSON 이 아니면 undefined) */
  public readonly serverError?: RemoteServerError;

  /**
   * @param message - stderr 에 출력할 오류 메시지
   * @param statusCode - HTTP 응답 상태 코드 (응답이 없으면 undefined)
   * @param toolName - 실패한 도구 이름
   * @param kind - 실패 종류 (생략 시 statusCode 유무로 추정 — 기존 3-인자 호출 호환)
   * @param serverError - HTTP 오류 JSON 본문의 reason·message (종료 코드 판정용)
   */
  constructor(
    message: string,
    statusCode?: number,
    toolName?: string,
    kind?: RemoteCallErrorKind,
    serverError?: RemoteServerError,
  ) {
    super(message);
    this.name = "RemoteCallError";
    this.statusCode = statusCode;
    this.toolName = toolName;
    this.kind = kind ?? (statusCode !== undefined ? "http" : "network");
    this.serverError = serverError;
  }
}

/**
 * 원격 호출 실패(RemoteCallError)를 CLI 종료 코드로 변환한다.
 * 응답 본문 전체의 키워드가 아닌 실패 종류·HTTP 상태·파싱된 서버 message 로만 결정한다 —
 * HTTP 오류 본문의 다른 필드에 "qdrant" 같은 단어가 섞여도 연결 실패(3)로 오분류되지 않게 하기 위함.
 *
 * - network / timeout → 3 (API 에 닿지 못함 — 재시도 대상)
 * - config → 2 (설정 오류 — URL·키·transport 를 고쳐야 함)
 * - HTTP 400 / 413 → 2 (입력 오류: 스키마 검증 실패·본문 크기 초과)
 * - HTTP 401 / 403 → 2 (자격 증명·설정 오류)
 * - HTTP 500 + 본문 reason "handler_threw" → API 는 살아 있고 핸들러가 던진 경우이므로
 *   서버 message 만 classifyConnectionError 로 판정한다 — 백엔드(Qdrant·MinIO·임베딩 등) 연결
 *   실패면 3, 아니면 1 (로컬 모드와 같은 규약)
 * - HTTP 502 / 503 / 504 → 3 (게이트웨이·프록시가 API 에 닿지 못함)
 * - 그 외 HTTP(404·405·409·422·429·기타 5xx, 2xx 비-JSON 본문 등) → 1
 *
 * @param err - callRemoteToolRaw / validateTransport 가 던진 에러
 * @returns 프로세스 종료 코드
 */
export function remoteCallExitCode(err: RemoteCallError): ExitCode {
  if (err.kind === "network" || err.kind === "timeout") return ExitCode.ConnectionError;
  if (err.kind === "config") return ExitCode.InputError;
  const status = err.statusCode;
  if (status === 400 || status === 413 || status === 401 || status === 403) {
    return ExitCode.InputError;
  }
  if (status === 500 && err.serverError?.reason === "handler_threw") {
    return classifyConnectionError(err.serverError.message ?? "")
      ? ExitCode.ConnectionError
      : ExitCode.HandlerError;
  }
  if (status === 502 || status === 503 || status === 504) {
    return ExitCode.ConnectionError;
  }
  return ExitCode.HandlerError;
}

// ─── 공개 API ────────────────────────────────────────────────────────────────

/**
 * thin client 강제 ON 상태를 설정한다.
 * `--remote` 플래그가 전달됐을 때 호출한다.
 * env ZIME_REMOTE 미설정이어도 활성화된다.
 *
 * @param on - true 면 강제 ON, false 면 해제
 */
export function setRemoteForceOn(on: boolean): void {
  _forceOn = on;
}

/**
 * thin client 강제 OFF 상태를 설정한다.
 * `--no-remote` 플래그가 전달됐을 때 호출한다.
 * env 가 켜져 있어도 원격 호출을 비활성화한다.
 *
 * @param off - true 면 강제 OFF, false 면 해제
 */
export function setRemoteForceOff(off: boolean): void {
  _forceOff = off;
}

/**
 * thin client 기능 활성화 여부를 반환한다.
 *
 * 다음 조건이 모두 만족될 때 true:
 *   1. 강제 ON(_forceOn) 이거나 ZIME_REMOTE === "true"
 *   2. 강제 OFF(_forceOff) 가 아님
 *   3. ZIME_API_URL 이 설정되어 있음
 *   4. ZIME_API_KEY 가 설정되어 있음
 *
 * fail-fast (P2-4): 원격 모드가 요청됐는데 env 가 불완전하면 로컬 직결 모드로
 * 조용히 폴백하지 않는다 — 누락 env 와 해결 방법을 stderr 에 출력하고
 * exit 2 (ExitCode.InputError) 로 즉시 종료한다. silent 폴백은 로컬 빈 DB 를
 * 읽어 "데이터 소실" 오인 또는 로컬 오저장을 유발하기 때문이다.
 * (`--no-remote` / ZIME_REMOTE 미설정 시의 정상 로컬 모드는 그대로 유지)
 * 안내문은 REMOTE_FAILURE_HINT 와 같은 정책으로 `--no-remote` / `unset ZIME_REMOTE` 를
 * mac mini 데이터와 분리된 진단 전용 로컬 백엔드 모드로만 소개하고,
 * classifyConnectionError 키워드(qdrant·minio·fetch failed 등)를 넣지 않는다.
 *
 * @returns 원격 모드 활성화 여부 (env 불완전 시 반환하지 않고 종료)
 */
export function isRemoteEnabled(): boolean {
  // 강제 OFF 가 최우선
  if (_forceOff) return false;

  const remoteFlag = _forceOn || process.env["ZIME_REMOTE"] === "true";
  if (!remoteFlag) return false;

  const apiUrl = process.env["ZIME_API_URL"];
  const apiKey = process.env["ZIME_API_KEY"];

  // 두 env 모두 존재하면 활성화
  if (apiUrl && apiKey) return true;

  // env 일부만 설정 — 폴백 금지, 명시적 에러 후 종료 (P2-4)
  const missing: string[] = [];
  if (!apiUrl) missing.push("ZIME_API_URL");
  if (!apiKey) missing.push("ZIME_API_KEY");
  process.stderr.write(
    `[zime-memory] 원격 모드(ZIME_REMOTE=true)가 요청됐지만 env 가 불완전합니다: ` +
    `${missing.join(", ")} 미설정.\n` +
    `데이터 정합성 보호를 위해 로컬 모드로 폴백하지 않고 종료합니다 ` +
    `(mac mini 가 단일 데이터 소스).\n` +
    `해결 방법:\n` +
    `  1) 누락된 env 를 설정하세요 (예: ~/.zshrc 또는 .env):\n` +
    missing.map((k) => `       export ${k}=...\n`).join("") +
    `     SSH 터널 경유라면 터널 상주 여부도 확인하세요 (127.0.0.1:7330).\n` +
    `  ※ --no-remote 플래그 또는 unset ZIME_REMOTE 는 로컬 백엔드로 전환하는 진단 전용 모드입니다 — ` +
    `mac mini 데이터와 분리되므로 평소 저장·조회에 쓰지 마세요.\n`
  );
  process.exit(ExitCode.InputError); // exit 2 — 입력/설정 오류
}

/**
 * mac mini API 로 도구를 호출하고 MCP envelope 를 벗긴 페이로드를 반환한다.
 * (기존 호출자 호환용 — envelope 의 isError 는 버려지므로, 종료 코드·출력 모드가
 * 필요한 호출자는 callRemoteToolRaw + toRemoteToolResponse 를 사용한다)
 *
 * @deprecated envelope 의 `isError` 를 버려 핸들러 에러를 성공처럼 보이게 한다.
 *   CLI 운영 경로(adapter)는 callRemoteToolRaw + toRemoteToolResponse 를 쓴다 —
 *   외부 호출 호환을 위해서만 남겨 둔다.
 * @param name - 도구 이름 (예: "memory_save")
 * @param args - 도구 인자 (JSON 직렬화 가능한 객체)
 * @returns unwrap 된 API 응답 페이로드
 * @throws RemoteCallError - timeout / 4xx / 5xx / 네트워크 실패
 */
export async function callRemoteTool<T = unknown>(
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  return unwrapMcpEnvelope(await callRemoteToolRaw(name, args)) as T;
}

/**
 * mac mini API 로 도구를 호출하고 응답 JSON 을 가공 없이(envelope 그대로) 반환한다.
 *
 * 동작 순서:
 *   1. ZIME_API_URL + name 으로 엔드포인트 URL 구성
 *   2. transport 보안 검증 (http:// 허용 호스트 체크)
 *   3. AbortController 로 timeout 설정 (기본 30초, ZIME_API_TIMEOUT_MS 로 override)
 *   4. POST 요청 전송
 *   5. response.ok false → RemoteCallError(kind "http", statusCode, JSON 본문의 reason·message) throw
 *      — 서버 본문(512자 이하)을 메시지에 남기고, REMOTE_FAILURE_HINT 는 연결 계열(종료 코드 3)일 때만 붙인다
 *   6. 성공 시 JSON 파싱 후 그대로 반환 (isError 플래그 보존) — 2xx 비-JSON 본문은 kind "http"(안내문 없음)
 *   7. timeout → kind "timeout", 네트워크 실패 → kind "network" RemoteCallError 변환 (안내문 포함)
 *
 * @param name - 도구 이름 (예: "memory_save")
 * @param args - 도구 인자 (JSON 직렬화 가능한 객체)
 * @returns API 응답 본문 (JSON 파싱 결과, 서버 envelope 원형)
 * @throws RemoteCallError - config(env·URL·transport) / http(4xx·5xx) / timeout / network 실패
 */
export async function callRemoteToolRaw(
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const apiUrl = process.env["ZIME_API_URL"];
  const apiKey = process.env["ZIME_API_KEY"];

  if (!apiUrl || !apiKey) {
    throw new RemoteCallError(
      "ZIME_API_URL 또는 ZIME_API_KEY 가 설정되지 않았습니다.",
      undefined,
      name,
      "config"
    );
  }

  // URL 구성 — 말미 slash 정규화 후 경로 병합
  const base = apiUrl.replace(/\/+$/, "");
  const endpoint = `${base}/tools/${encodeURIComponent(name)}`;

  // ── transport 보안 검증 (Plan §5.3) ────────────────────────────────────────
  validateTransport(endpoint, name);

  // ── timeout 설정 ────────────────────────────────────────────────────────────
  const timeoutMs = parseTimeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  /** 응답 상태 코드 — 2xx 본문 JSON 파싱 실패를 네트워크 실패와 구분하는 데 쓴다 */
  let responseStatus: number | undefined;

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        // API KEY 는 로그에 출력하지 않는다 — 마스킹 처리 (Plan §5.4)
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(args),
      signal: controller.signal,
    });
    responseStatus = response.status;

    if (!response.ok) {
      // 응답 본문에서 오류 메시지 추출 시도 (API 키 노출 방지 위해 헤더 포함 금지)
      let detail = "";
      /** JSON 오류 본문의 reason·message — 종료 코드는 본문 전체가 아닌 이 message 로만 판정한다 */
      let serverError: RemoteServerError | undefined;
      try {
        const body = await response.text();
        // 본문이 짧을 때만 포함 (토큰/키 노출 방어)
        if (body.length <= 512) detail = ` — ${body}`;
        const parsed: unknown = JSON.parse(body);
        if (parsed && typeof parsed === "object") {
          const { reason, message } = parsed as Record<string, unknown>;
          serverError = {
            reason: typeof reason === "string" ? reason : undefined,
            message: typeof message === "string" ? message : undefined,
          };
        }
      } catch {
        // 본문 읽기·JSON 파싱 실패는 무시 (프록시 HTML 오류 페이지 등 — serverError 없음)
      }
      const failure = `API 호출 실패 [${name}]: HTTP ${response.status}${detail}`;
      const httpError = new RemoteCallError(failure, response.status, name, "http", serverError);
      // 도달성 점검 안내는 연결 계열(종료 코드 3 — 502/503/504, 백엔드 연결 실패로 판정된 500 handler_threw)에만
      // 붙인다 — 400/401/403/413·404 등은 API 가 응답한 것이므로 서버 본문만 남겨 원인을 가리지 않는다
      if (remoteCallExitCode(httpError) !== ExitCode.ConnectionError) throw httpError;
      throw new RemoteCallError(
        `${failure}\n${REMOTE_FAILURE_HINT}`,
        response.status,
        name,
        "http",
        serverError
      );
    }

    // envelope 원형 반환 — isError 판정·출력 모드 적용은 호출자(adapter) 몫
    return (await response.json()) as unknown;
  } catch (err) {
    if (err instanceof RemoteCallError) throw err;

    // AbortController 에 의한 timeout
    if (err instanceof Error && err.name === "AbortError") {
      throw new RemoteCallError(
        `API 호출 timeout [${name}]: ${timeoutMs}ms 초과\n` +
        REMOTE_FAILURE_HINT,
        undefined,
        name,
        "timeout"
      );
    }

    const msg = err instanceof Error ? err.message : String(err);

    // 서버는 응답했지만 본문이 JSON 이 아님 (프록시 오류 페이지 등) — 연결 실패가 아니므로(종료 코드 1)
    // 도달성 점검 안내를 붙이지 않는다
    if (err instanceof SyntaxError && responseStatus !== undefined) {
      throw new RemoteCallError(
        `API 응답 파싱 실패 [${name}]: HTTP ${responseStatus} — JSON 이 아닌 본문 (${msg})`,
        responseStatus,
        name,
        "http"
      );
    }

    // 네트워크 실패 (ECONNREFUSED, ENOTFOUND 등)
    throw new RemoteCallError(
      `API 네트워크 실패 [${name}]: ${msg}\n` +
      REMOTE_FAILURE_HINT,
      undefined,
      name,
      "network"
    );
  } finally {
    clearTimeout(timer);
  }
}

// ─── 내부 헬퍼 ───────────────────────────────────────────────────────────────

/**
 * MCP envelope 응답을 raw JSON 으로 unwrap 한다.
 *
 * mac mini API 컨테이너가 MCP 표준 envelope 형식으로 응답하는 경우:
 *   { content: [{ type: "text", text: "<JSON-string>" }] }
 * → 내부 JSON string 을 파싱해 반환한다.
 *
 * envelope 패턴이 아니거나 내부 text 가 JSON 이 아닌 경우 원본을 그대로 반환한다.
 *
 * @param value - response.json() 결과
 * @returns unwrap 된 값 또는 원본 값
 */
export function unwrapMcpEnvelope(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    "content" in value &&
    Array.isArray((value as { content?: unknown }).content)
  ) {
    const arr = (value as { content: unknown[] }).content;
    if (arr.length > 0) {
      const first = arr[0] as Record<string, unknown> | undefined;
      if (first && first.type === "text" && typeof first.text === "string") {
        try {
          return JSON.parse(first.text);
        } catch {
          /* JSON parse 실패 시 원본 envelope 그대로 반환 */
          return value;
        }
      }
    }
  }
  return value;
}

/**
 * 원격 API 원본 응답을 로컬 핸들러 결과와 같은 ToolResponse 로 정규화한다.
 * adapter 가 formatResponse(--field/-q/--json/--compact)와 종료 코드 판정을
 * 로컬 모드와 동일하게 적용하기 위해 쓴다.
 *
 * - envelope(`{content:[{type:"text",text}]}`) → text 원문을 그대로 content 로 사용
 * - 그 외 JSON → `JSON.stringify(raw)` 를 text 로 감싼다
 * - `isError === true` 는 보존한다 — 서버는 핸들러 에러도 HTTP 200 envelope 로 돌려준다
 *   (bulk-delete preview 처럼 isError 없는 `success:false` 는 성공으로 취급)
 *
 * @param raw - callRemoteToolRaw 가 반환한 응답 JSON
 * @returns 로컬 모드와 동일한 형태의 ToolResponse
 */
export function toRemoteToolResponse(raw: unknown): ToolResponse {
  const obj =
    raw && typeof raw === "object"
      ? (raw as { content?: unknown; isError?: unknown })
      : undefined;
  const first = Array.isArray(obj?.content)
    ? (obj.content[0] as Record<string, unknown> | undefined)
    : undefined;
  const text =
    first && first.type === "text" && typeof first.text === "string"
      ? first.text
      : JSON.stringify(raw);
  return {
    content: [{ type: "text", text }],
    ...(obj?.isError === true ? { isError: true } : {}),
  };
}

/**
 * transport 보안 정책을 검증한다 (Plan §5.3).
 *
 * - https:// → 무조건 허용
 * - http:// + 허용 호스트(127.0.0.1 / localhost) → 허용
 * - http:// + 그 외 호스트 → RemoteCallError throw
 * 모든 위반은 요청 전 설정 오류이므로 kind "config"(종료 코드 2)로 던진다.
 *
 * @param url - 검증할 엔드포인트 URL 문자열
 * @param toolName - 에러 컨텍스트용 도구 이름
 * @throws RemoteCallError - 보안 정책 위반 시 (kind "config")
 */
export function validateTransport(url: string, toolName: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RemoteCallError(
      `유효하지 않은 ZIME_API_URL: ${url}`,
      undefined,
      toolName,
      "config"
    );
  }

  if (parsed.protocol === "https:") return;

  if (parsed.protocol === "http:") {
    const host = parsed.hostname;
    if (ALLOWED_HTTP_HOSTS.has(host)) return;
    throw new RemoteCallError(
      `보안 정책 위반: http:// 는 LAN/loopback 호스트만 허용됩니다 ` +
      `(허용 목록: ${[...ALLOWED_HTTP_HOSTS].join(", ")}). ` +
      `수신된 호스트: ${host}. ZIME_API_URL 에 https:// 를 사용하세요.`,
      undefined,
      toolName,
      "config"
    );
  }

  throw new RemoteCallError(
    `지원하지 않는 프로토콜: ${parsed.protocol}. http:// 또는 https:// 만 허용됩니다.`,
    undefined,
    toolName,
    "config"
  );
}

/**
 * API 호출 timeout 값(ms)을 결정한다.
 *
 * ZIME_API_TIMEOUT_MS env 가 유효한 양의 정수면 해당 값을 사용한다.
 * 미설정 또는 파싱 실패 시 기본값 30000ms(30초)를 반환한다.
 *
 * @returns timeout 값 (밀리초)
 */
function parseTimeoutMs(): number {
  const raw = process.env["ZIME_API_TIMEOUT_MS"];
  if (!raw) return 30_000;
  const parsed = parseInt(raw, 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return 30_000;
}

/** 원격 download 기본(base64) 경로의 크기 상한 기본값 — 20MB */
export const DEFAULT_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;

/**
 * 원격 download 기본(base64) 경로의 크기 상한(바이트)을 결정한다 (D1 리뷰 1차).
 * ZIME_DOWNLOAD_MAX_BYTES 가 비었거나 없으면 기본 20MB. 값이 있으면 양의 정수(바이트)만 받는다 —
 * 상한을 올리려고 넣은 값("20MB" 등)이 조용히 기본값으로 바뀌지 않도록 timeout 과 달리 설정 오류(exit 2)로 거부한다.
 *
 * @returns 상한 (바이트)
 * @throws RemoteCallError(kind "config") 값이 양의 정수가 아니면
 */
export function parseDownloadMaxBytes(): number {
  const raw = process.env["ZIME_DOWNLOAD_MAX_BYTES"];
  if (raw === undefined || raw === "") return DEFAULT_DOWNLOAD_MAX_BYTES;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new RemoteCallError(
      `ZIME_DOWNLOAD_MAX_BYTES 는 양의 정수(바이트)여야 합니다 (현재 길이 ${raw.length}자 — 예: 52428800 = 50MB)`,
      undefined,
      "memory_download",
      "config",
    );
  }
  return parsed;
}

/**
 * update --description 지원 여부 탐침에 보내는 인자 (D7 혼합 버전).
 * id 가 UUID 가 아니라 어느 API 버전에서도 스키마 검증(HTTP 400)에서 끝나고 핸들러는 실행되지 않는다(부작용 없음).
 * description 빈 문자열은 신 API 스키마(min 1)에서만 issue 를 만든다 — 구 API 는 모르는 키라 strip 한다.
 */
export const UPDATE_DESCRIPTION_PROBE_ARGS: Readonly<Record<string, unknown>> = Object.freeze({
  id: "zime-memory-capability-probe",
  store: "images",
  description: "",
});

/**
 * 연결된 API 의 memory_update 가 description(images/files 검색 텍스트)을 아는지 부작용 없이 확인한다 (D7 혼합 버전).
 * 구 API 는 description 을 zod strip 으로 조용히 버리므로(HTTP 200) 보내기 전에 확인한다. 패키지 버전은 신·구 API 가 같아
 * `/version` 으로는 가를 수 없다. 탐침 응답의 schema_validation issue 에 description 경로가 있으면 지원으로 본다.
 * 2xx·schema_validation 이 아닌 400 은 판단할 수 없으므로 미지원(fail-closed)으로 보고, 그 밖의 실패(401·5xx·네트워크·timeout·설정)는
 * 원래 원인과 종료 코드가 보이도록 그대로 던진다.
 *
 * @returns 지원하면 true
 * @throws RemoteCallError HTTP 400 이 아닌 실패
 */
export async function remoteSupportsUpdateDescription(): Promise<boolean> {
  try {
    await callRemoteToolRaw("memory_update", { ...UPDATE_DESCRIPTION_PROBE_ARGS });
    return false;
  } catch (err) {
    if (!(err instanceof RemoteCallError) || err.kind !== "http" || err.statusCode !== 400) throw err;
    if (err.serverError?.reason !== "schema_validation") return false;
    try {
      const issues: unknown = JSON.parse(err.serverError.message ?? "");
      return (
        Array.isArray(issues) &&
        issues.some((issue) => Array.isArray((issue as { path?: unknown })?.path) && (issue as { path: unknown[] }).path[0] === "description")
      );
    } catch {
      return false;
    }
  }
}
