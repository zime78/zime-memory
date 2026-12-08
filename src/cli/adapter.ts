/**
 * Zod → commander 자동 어댑터
 * toolRegistry 의 각 ToolDefinition 을 commander 하위 커맨드로 등록한다.
 * 스키마 형태로부터 옵션/positional 을 자동 추론하므로 핸들러 수정이 필요 없다.
 */

import { Command, InvalidArgumentError, Option } from "commander";
import { z } from "zod";
import type { ZodTypeAny } from "zod";
import type * as zCore from "zod/v4/core";
import type { ToolDefinition } from "../tools/registry.js";
import type { ToolResponse } from "../utils/response.js";
import { ExitCode, classifyConnectionError } from "./exitCodes.js";
import {
  readStdinJSON,
  parseJsonArg,
  mergeInputs,
  writeStdout,
  writeStderr,
  StdoutWriteError,
} from "./io.js";
import { formatResponse, extractPayload, type OutputMode } from "./format.js";
import { hasInvalidIncludeJira, jiraGuardActive, stripJiraSearchEnvelope } from "./jiraGuard.js";
import { bulkDeleteFilterRejection } from "../tools/memoryBulkDelete.js";
import {
  isRemoteEnabled,
  callRemoteToolRaw,
  toRemoteToolResponse,
  unwrapMcpEnvelope,
  RemoteCallError,
  remoteCallExitCode,
  parseDownloadMaxBytes,
  remoteSupportsUpdateDescription,
} from "./remoteClient.js";

/**
 * thin client 모드(ZIME_REMOTE=true)에서 mac mini API 로 위임 가능한 도구 화이트리스트.
 * 노트북 로컬 디스크에 의존하는 입력(filePath 등)은 assertRemoteArgsAllowed 에서 별도 차단한다.
 */
const REMOTE_ENABLED_TOOLS: ReadonlySet<string> = new Set([
  "memory_save",
  "memory_search",
  "memory_list",
  "memory_get",
  "memory_update",
  "memory_delete",
  "memory_export",
  "memory_import",
  "memory_count",
  "memory_bulk_delete",
  "memory_reindex",
  "memory_link",
  "memory_summarize",
  "memory_backup",
  "memory_download",
  "memory_migrate",
  "memory_restore",
  "memory_hard_purge",
  "memory_stats",
]);

/**
 * positional `[id]` 값 검증용 UUID 스키마 — registerField 가 uuid 검사가 있는 id 필드만 positional 로
 * 등록하므로, 같은 zod uuid 판정으로 Zod 전체 검증(원격은 서버 검증)을 기다리지 않고 먼저 거른다.
 */
const POSITIONAL_ID_SCHEMA = z.guid();

/** 도구 이름 변환: memory_save → save, memory_hard_purge → hard-purge */
function toCommandName(toolName: string): string {
  return toolName.replace(/^memory_/, "").replace(/_/g, "-");
}

/** snake_case / camelCase 옵션 키를 kebab-case 플래그 이름으로 변환 */
function toFlag(key: string): string {
  return key
    .replace(/_/g, "-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase();
}

/** Zod 4 core 순회용 타입으로 변환한다. 런타임 객체는 그대로이며 파싱에는 관여하지 않는다. */
function asCoreSchema(schema: ZodTypeAny): zCore.$ZodTypes {
  return schema as unknown as zCore.$ZodTypes;
}

/**
 * Zod 4 pipe 에서 CLI 입력 형태를 나타내는 스키마를 고른다.
 * preprocess 는 `transform -> 실제 입력 스키마` 구조이므로 out 을, 일반 transform 은
 * `실제 입력 스키마 -> transform` 구조이므로 in 을 사용한다. 이는 Zod 3 ZodEffects 의
 * 내부 schema 를 사용하던 동작과 같다.
 */
function pipeInputSchema(def: zCore.$ZodPipeDef): ZodTypeAny {
  const inputDef = def.in._zod.def;
  return (inputDef.type === "transform" ? def.out : def.in) as ZodTypeAny;
}

/** Zod 래퍼(optional/default/nullable/preprocess/transform)를 벗겨 base 스키마 반환 */
function unwrap(schema: ZodTypeAny): {
  base: ZodTypeAny;
  isOptional: boolean;
  defaultValue: unknown | undefined;
  description: string | undefined;
} {
  let cur: ZodTypeAny = schema;
  let isOptional = false;
  let defaultValue: unknown | undefined;
  let description: string | undefined = schema.description;

  // 반복적으로 래퍼 풀기 (최대 10단계 — 무한루프 방지)
  for (let i = 0; i < 10; i++) {
    const def = asCoreSchema(cur)._zod.def;

    if (!description && cur.description) {
      description = cur.description;
    }

    switch (def.type) {
      case "optional": {
        isOptional = true;
        cur = def.innerType as ZodTypeAny;
        continue;
      }
      case "nullable": {
        cur = def.innerType as ZodTypeAny;
        continue;
      }
      case "default": {
        defaultValue = def.defaultValue;
        cur = def.innerType as ZodTypeAny;
        continue;
      }
      case "pipe": {
        cur = pipeInputSchema(def);
        continue;
      }
      default:
        return { base: cur, isOptional, defaultValue, description };
    }
  }
  return { base: cur, isOptional, defaultValue, description };
}

/**
 * ZodObject 에서 shape 추출.
 * Zod 4 pipe(.preprocess/.transform) / optional / default / nullable 등
 * 래퍼로 감싸져 있어도 내부 object 를 찾아 shape 를 반환한다.
 * 내부가 ZodObject 가 아니면 undefined.
 */
function getShape(
  schema: ZodTypeAny,
): Record<string, ZodTypeAny> | undefined {
  const visit = (
    cur: ZodTypeAny,
    depth: number,
  ): Record<string, ZodTypeAny> | undefined => {
    if (depth >= 10) return undefined;
    const def = asCoreSchema(cur)._zod.def;
    switch (def.type) {
      case "object":
        return def.shape as Record<string, ZodTypeAny>;
      case "optional":
      case "default":
      case "nullable":
        return visit(def.innerType as ZodTypeAny, depth + 1);
      case "pipe":
        // preprocess 는 out, 일반 transform 은 in 에 원래 객체가 있다. 먼저 CLI 입력 쪽을
        // 찾고, 합성 pipe 를 위해 반대쪽도 확인한다.
        return (
          visit(pipeInputSchema(def), depth + 1) ??
          visit(
            (pipeInputSchema(def) === def.in ? def.out : def.in) as ZodTypeAny,
            depth + 1,
          )
        );
      default:
        return undefined;
    }
  };

  return visit(schema, 0);
}

/** Zod 4 core check 정의에서 UUID 문자열 제약을 판별한다. */
function isUuidString(schema: ZodTypeAny): boolean {
  const def = asCoreSchema(schema)._zod.def;
  if (def.type !== "string") return false;

  // z.uuid() 같은 string-format 스키마는 스키마 정의 자체가 format 을 가진다.
  if ("format" in def && (def.format === "uuid" || def.format === "guid")) return true;

  // z.guid() 는 별도 string_format check 로 등록된다.
  return (def.checks ?? []).some((check) => {
    const checkDef = (check as zCore.$ZodChecks)._zod.def;
    return (
      checkDef.check === "string_format" &&
      "format" in checkDef &&
      (checkDef.format === "uuid" || checkDef.format === "guid")
    );
  });
}

/**
 * 배열 옵션(non-variadic 반복형)의 값 누적 파서.
 * `--tags a,b`(CSV 분할)와 `--tags a --tags b`(반복 지정)를 모두 같은 배열로 모은다.
 * 옵션 1회당 값 1개만 받으므로 `--tags a b` 의 `b` 는 초과 positional 로 남아 거부된다.
 *
 * @param value - 이번에 지정된 옵션 값 1개
 * @param previous - 지금까지 누적된 값 (첫 호출은 기본값 또는 undefined)
 * @returns 누적된 문자열 배열
 */
function collectArray(value: string, previous: unknown): string[] {
  const prev = Array.isArray(previous) ? (previous as string[]) : [];
  // CSV 값 허용
  const parts = value.includes(",")
    ? value.split(",").map((s) => s.trim()).filter(Boolean)
    : [value];
  return [...prev, ...parts];
}

/**
 * number 파서 — 정수면 parseInt, 아니면 parseFloat.
 * commander 의 `InvalidArgumentError` 를 던져야 exitOverride 경로에서 입력 오류(exit 2)로
 * 분류된다 — 일반 Error 는 핸들러 오류(exit 1)로 오분류돼 README 의 exit code 표와 어긋난다.
 */
function parseNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new InvalidArgumentError(`숫자로 변환할 수 없음: ${value}`);
  }
  return n;
}

/**
 * JSON 문자열 파서 — 객체/중첩 스키마 옵션용.
 * parseNumber 와 동일한 이유로 `InvalidArgumentError` 를 던져 exit 2 로 분류시킨다.
 */
function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch (err) {
    throw new InvalidArgumentError(
      `JSON parse 실패 (${value}): ${(err as Error).message}`,
    );
  }
}

/**
 * 스키마 필드 하나를 commander 에 등록한다.
 * id 같은 UUID 필드는 positional argument 로, 나머지는 option 으로 처리.
 */
function registerField(
  command: Command,
  key: string,
  schema: ZodTypeAny,
  positionalKeys: Set<string>,
): void {
  const { base, isOptional, defaultValue, description } = unwrap(schema);
  const def = asCoreSchema(base)._zod.def;
  const schemaType = def.type;
  const flag = toFlag(key);
  const desc = description ?? key;

  // positional 후보: id 키 + UUID 문자열
  // 항상 optional `[id]` 로 등록 — JSON/stdin/flag 어떤 경로로든 값이 올 수 있고,
  // 최종 required 여부는 Zod 스키마가 merge 된 입력에 대해 검증한다.
  const isUuidId =
    key === "id" && schemaType === "string" && isUuidString(base);
  if (isUuidId) {
    positionalKeys.add(key);
    command.argument(`[${key}]`, desc);
    return;
  }

  // 타입별 옵션 등록
  switch (schemaType) {
    case "enum": {
      const values = Object.values(def.entries).filter(
        (value): value is string => typeof value === "string",
      );
      const opt = new Option(`--${flag} <value>`, desc).choices(values);
      if (defaultValue !== undefined) opt.default(defaultValue);
      command.addOption(opt);
      return;
    }
    case "boolean": {
      if (defaultValue === true) {
        // default true → --no-<flag> 로 off. 동시에 --<flag> 도 허용 (redundant 하지만
        // CLI 문법의 완전성을 위해; 사용자가 명시적으로 on 을 표기하는 경우 지원).
        command.option(`--no-${flag}`, desc);
        command.option(`--${flag}`, desc);
      } else {
        const opt = new Option(`--${flag}`, desc);
        if (defaultValue === false) opt.default(false);
        command.addOption(opt);
      }
      return;
    }
    case "number": {
      const opt = new Option(`--${flag} <n>`, desc).argParser(parseNumber);
      if (defaultValue !== undefined) opt.default(defaultValue);
      command.addOption(opt);
      return;
    }
    case "array": {
      // non-variadic 반복형 + CSV 허용 — variadic(<value...>)은 뒤따르는 positional(본문 등)까지
      // 배열 값으로 흡수해 `update <id> --tags ops "새 본문"` 이 tags 로 조용히 전송되던 결함이 있었다.
      const opt = new Option(
        `--${flag} <value>`,
        `${desc} (쉼표 구분 또는 --${flag} 반복 지정)`,
      ).argParser(collectArray);
      if (defaultValue !== undefined) opt.default(defaultValue);
      command.addOption(opt);
      return;
    }
    case "object":
    case "record": {
      // 중첩 스키마는 JSON 문자열로만 받음
      const opt = new Option(
        `--${flag} <json>`,
        `${desc} (JSON 문자열)`,
      ).argParser(parseJsonObject);
      if (defaultValue !== undefined) opt.default(defaultValue);
      command.addOption(opt);
      return;
    }
    case "string":
    default: {
      const opt = new Option(`--${flag} <value>`, desc);
      if (defaultValue !== undefined) opt.default(defaultValue);
      command.addOption(opt);
      return;
    }
  }
}

/**
 * commander 가 options() 로 반환한 키를 스키마 키로 되돌린다.
 * commander 는 kebab-case flag 를 camelCase 로 자동 변환 (--wait-sync → waitSync).
 * 스키마 키가 이미 camelCase 이므로 대부분 그대로 일치.
 */
function normalizeOptionKeys(
  rawOpts: Record<string, unknown>,
  schemaKeys: string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const lookup = new Map(schemaKeys.map((k) => [k.toLowerCase(), k]));
  for (const [k, v] of Object.entries(rawOpts)) {
    if (v === undefined) continue;
    const hit = lookup.get(k.toLowerCase());
    out[hit ?? k] = v;
  }
  return out;
}

/**
 * ToolResponse 를 포매팅해 stdout 에 쓰고 종료 코드를 반환한다.
 * isError 인 경우 에러 텍스트를 classifyConnectionError 로 재분류하여
 * 백엔드 연결 실패(3) 와 일반 핸들러 에러(1) 를 구분한다.
 * 로컬·원격 모드가 같은 종료 코드 규약을 쓰도록 두 경로 모두 이 함수를 거친다.
 * stdout 쓰기가 끝날 때까지 기다린 뒤 종료한다 — 파이프 출력이 64KiB 에서 잘리지 않게 한다.
 * 에러 응답을 --field / -q 로 받으면 고른 경로가 에러 페이로드에 없어 stdout 이 비고 사유가
 * 사라지므로, 두 모드에서는 에러 사유(`error` → `message` → 원문)를 stderr 에 항상 쓴다.
 * 이 stderr 쓰기도 완료를 기다린다(writeStderr) — stdout 이 비면 곧바로 종료하므로 기다리지 않으면
 * 파이프 stderr 의 긴 사유가 64KiB 에서 잘린다. stderr 쓰기 오류는 무시해 의도한 종료 코드를 지킨다.
 * stdout 쓰기 오류(EPIPE 제외)는 StdoutWriteError 로 reject 되어 호출자 catch 에서 exit 1 이 된다.
 *
 * @param toolName - stderr 사유 줄 머리에 붙일 도구 이름 (예: memory_search)
 * @param resp - 로컬 핸들러 결과 또는 toRemoteToolResponse 로 정규화한 원격 응답
 * @param opts - 출력 모드 옵션 (--field / -q / --json / --compact)
 * @param renderedText - 지정 시 formatResponse 대신 그대로 출력할 문자열
 *   (원격 기본 출력의 하위 호환 1줄 JSON 용 — 종료 코드 판정은 resp 기준으로 동일)
 */
async function writeResponseAndExit(
  toolName: string,
  resp: ToolResponse,
  opts: { mode: OutputMode; field?: string; compact?: boolean },
  renderedText?: string,
): Promise<never> {
  if (resp.isError && (opts.mode === "field" || opts.mode === "quiet")) {
    // stdout 출력은 바꾸지 않고(파이프 소비자 계약 유지) 사유만 stderr 로 먼저 남긴다
    const payload = extractPayload(resp);
    const obj =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : undefined;
    const reason =
      typeof obj?.error === "string"
        ? obj.error
        : typeof obj?.message === "string"
          ? obj.message
          : (resp.content?.[0]?.text ?? "");
    await writeStderr(`[${toolName}] ${reason}\n`);
  }
  const text = renderedText ?? formatResponse(resp, opts);
  if (text.length > 0) {
    await writeStdout(`${text}\n`);
  }
  if (!resp.isError) {
    process.exit(ExitCode.Success);
  }
  // 에러 문자열을 응답 콘텐츠에서 추출해 연결 실패 여부 판정
  const rawText = resp.content?.[0]?.text ?? "";
  if (classifyConnectionError(rawText)) {
    process.exit(ExitCode.ConnectionError);
  }
  process.exit(ExitCode.HandlerError);
}

/**
 * 객체에서 키 하나를 뺀 얕은 사본을 돌려준다(원본 불변).
 *
 * @param args - 원격 호출 인자
 * @param key - 뺄 키
 */
function withoutKey(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...args };
  delete copy[key];
  return copy;
}

/**
 * 원격 모드에서 노트북 로컬 디스크에 의존하는 입력(filePath)을 API 호출 전에 거부한다.
 * D5: 입력 오류이므로 종료 코드 계약(0/1/2/3)의 InputError(exit 2)로 끝낸다 — 일반 Error 로 던지면 catch 에서 exit 1 이 됐다.
 *
 * @param toolName - stderr 줄 머리에 붙일 도구 이름 (예: memory_save)
 * @param args - 원격 호출 인자 (병합 후)
 */
function assertRemoteArgsAllowed(toolName: string, args: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(args, "filePath") && args.filePath !== undefined) {
    process.stderr.write(
      `[${toolName}] remote/API mode에서는 filePath 입력을 허용하지 않습니다. ` +
        "원격 호출에는 fileData(base64)를 사용하세요.\n",
    );
    process.exit(ExitCode.InputError);
  }
}

/**
 * positional id 와 JSON 입력(--input / deprecated --json)의 `id` 가 함께 지정되면 입력 오류(exit 2)로 종료한다.
 * mergeInputs 는 JSON 값이 positional 을 덮어쓰므로 둘 다 있으면 positional 쪽이 조용히 버려진다 —
 * 예: `update --input - --related-ids <A> <B>` 는 배열 옵션 뒤 UUID `<B>` 가 id 자리로 밀려나 유실된다.
 * 두 값이 다르면 어느 쪽이 의도인지 입력만으로는 알 수 없으므로 거부하지만,
 * 두 값이 같은 UUID(대소문자 무시)면 `update <id> --input @payload.json`처럼 payload 가 같은
 * id 를 반복 기재한 정상 사용이므로 통과시킨다.
 * 원격·로컬 분기 모두 JSON 입력을 해석한 직후, API 호출·핸들러 실행 전에 부른다.
 *
 * @param toolName - stderr 줄 머리에 붙일 도구 이름 (예: memory_update)
 * @param positionalId - commander 가 [id] 자리에 채운 값 (없으면 undefined — 빈 문자열은 없는 것으로 본다)
 * @param jsonInput - parseJsonArg 로 해석한 JSON 입력 (없으면 null)
 * @param arrayHint - 배열 옵션 문법 안내 (배열 옵션이 없는 명령은 빈 문자열)
 */
function exitOnIdConflict(
  toolName: string,
  positionalId: unknown,
  jsonInput: unknown,
  arrayHint: string,
): void {
  if (positionalId === undefined || positionalId === "") return;
  if (!jsonInput || typeof jsonInput !== "object" || Array.isArray(jsonInput)) return;
  if (!Object.prototype.hasOwnProperty.call(jsonInput, "id")) return;
  const jsonId = (jsonInput as { id?: unknown }).id;
  if (
    typeof positionalId === "string" &&
    typeof jsonId === "string" &&
    positionalId.toLowerCase() === jsonId.toLowerCase()
  ) {
    return;
  }
  process.stderr.write(
    `[${toolName}] id 가 positional 인자와 JSON 입력(--input)에 함께 지정됐습니다 — ` +
      `한 곳에만 지정하세요.${arrayHint}\n`,
  );
  process.exit(ExitCode.InputError);
}

/**
 * 하위 명령 원본 토큰에서 첫 operand(= commander 가 positional `[id]` 에 바인딩한 값) 바로 앞 토큰이
 * 배열 옵션의 값이면 그 배열 옵션의 long flag 를 돌려준다.
 * 배열 옵션은 1회 1값(non-variadic)이라 `update --related-ids <A> <B>` 의 `<B>` 가 `[id]` 로 바인딩되는데,
 * 파싱이 끝난 옵션 값에는 토큰 순서가 남지 않으므로 원본 토큰을 commander 12 `parseOptions` 와 같은
 * 규칙으로 다시 훑는다 — 값 필수 옵션은 다음 토큰을 항상 소비, 값 선택 옵션(`--json [src]`)은 다음 토큰이
 * 옵션 모양이 아닐 때만 소비, `--flag=value` 는 한 토큰, `--` 이후는 모두 operand(명시적 종료라 인접으로 보지 않음).
 * 알 수 없는 옵션은 action 진입 전에 commander 가 이미 exit 2 로 끝냈으므로 고려하지 않는다.
 * 배열 옵션 판별은 스키마의 ZodArray 필드에만 붙는 collectArray 파서로 한다(플래그 이름 하드코딩 없음).
 *
 * @param command - 파싱이 끝난 하위 명령 (옵션 정의 조회용)
 * @param tokens - 하위 명령 이름 뒤의 원본 argv 토큰
 * @returns 첫 operand 바로 앞이 배열 옵션 값이면 그 옵션의 long flag, 아니면 undefined
 */
function findArrayFlagBeforeFirstOperand(
  command: Command,
  tokens: readonly string[],
): string | undefined {
  const looksLikeOption = (t: string): boolean => t.length > 1 && t.startsWith("-");
  const findOption = (flag: string) =>
    command.options.find((o) => o.long === flag || o.short === flag);
  const arrayFlagOf = (o: { long?: string; parseArg?: unknown }): string | undefined =>
    o.parseArg === collectArray ? o.long : undefined;

  // 직전에 소비한 토큰이 배열 옵션 값이면 그 옵션의 long flag
  let prevArrayFlag: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") return undefined;
    if (looksLikeOption(tok)) {
      const opt = findOption(tok);
      if (opt) {
        if (opt.required) {
          i += 1; // 값 토큰 소비 (옵션 모양이어도 소비 — commander 와 동일)
          prevArrayFlag = arrayFlagOf(opt);
        } else {
          if (opt.optional && i + 1 < tokens.length && !looksLikeOption(tokens[i + 1])) {
            i += 1;
          }
          prevArrayFlag = undefined;
        }
        continue;
      }
    }
    if (/^--[^=]+=/.test(tok)) {
      const opt = findOption(tok.slice(0, tok.indexOf("=")));
      if (opt && (opt.required || opt.optional)) {
        prevArrayFlag = arrayFlagOf(opt);
        continue;
      }
    }
    // 첫 operand 에 도달 — 바로 앞 토큰 기준으로 판정
    return prevArrayFlag;
  }
  return undefined;
}

/**
 * 전체 toolRegistry 를 순회하며 commander 에 하위 커맨드를 등록한다.
 * 글로벌 옵션(--json/--quiet/--field/--compact)은 호출측(main.ts)에서
 * program 에 먼저 추가해 두어야 한다.
 */
export function registerTools(
  program: Command,
  tools: ToolDefinition[],
): void {
  for (const tool of tools) {
    const cmdName = toCommandName(tool.name);
    const cmd = program.command(cmdName).description(tool.description);

    const shape = getShape(tool.schema);
    const positionalKeys = new Set<string>();
    const schemaKeys = shape ? Object.keys(shape) : [];

    if (shape) {
      for (const [key, field] of Object.entries(shape)) {
        registerField(cmd, key, field, positionalKeys);
      }
    }

    // JSON 입력 옵션 — 정식 이름은 --input <src>.
    // (P2-2) 과거 `--json <src>`(값 필수)가 root-level 부울 --json(JSON 출력)을 가려
    // `stats --json` 이 "argument missing" 에러를 내던 이름 충돌로 rename 됨.
    cmd.option("--input <src>", "인자를 JSON 으로 전달 (@file / - / literal)");
    // deprecated 별칭: `--json <값>` 은 기존과 동일하게 JSON 입력으로 동작 유지.
    // 값을 생략한 `--json`([src] optional value)은 부울 true 가 되어 root-level
    // JSON 출력 플래그처럼 동작한다 (아래 mode 판정이 optsWithGlobals 의 truthy 로 처리)
    // — `stats --json` 처럼 출력 플래그로 오인 입력한 경우를 에러 대신 수용하기 위함.
    cmd.addOption(
      new Option(
        "--json [src]",
        "(deprecated — --input 사용) 인자를 JSON 으로 전달. 값 없이 쓰면 JSON 출력 플래그로 동작",
      ),
    );

    cmd.action(async (...rawArgs) => {
      // commander action 시그니처: (...positional, options, command)
      const command = rawArgs[rawArgs.length - 1] as Command;
      const cmdOpts = rawArgs[rawArgs.length - 2] as Record<string, unknown>;
      const positionalValues = rawArgs.slice(0, rawArgs.length - 2);

      // 배열 옵션(non-variadic) 문법 안내 — `--tags a b` 의 `b` 는 초과 positional 이 되거나
      // [id] 자리를 채우므로, 아래 초과 positional·id 자리 오염 거부 메시지에 공통으로 붙인다
      const arrayFlags = cmd.options
        .filter((o) => (o.parseArg as unknown) === collectArray)
        .map((o) => o.long ?? "");
      const arrayHint =
        arrayFlags.length > 0
          ? ` 배열 옵션(${arrayFlags.join(", ")})은 쉼표 구분(${arrayFlags[0]} a,b) 또는 ` +
            `반복(${arrayFlags[0]} a ${arrayFlags[0]} b)으로 지정하세요.`
          : "";

      // 초과 positional 거부 — commander 12 는 선언되지 않은 positional 을 조용히 버리므로
      // (`save "본문" --title x` → 본문 유실) 원격/로컬 분기 전에 입력 오류(exit 2)로 막는다.
      // command.args 는 선언된 positional(UUID id)과 초과분을 모두 담는다.
      // 빈 문자열("")은 셸 변수 치환 잔여물로 보고 없는 것으로 취급한다.
      const excessArgs = command.args
        .slice(positionalKeys.size)
        .filter((a) => a !== "");
      if (excessArgs.length > 0) {
        // 인자 값은 한 글자도 표시하지 않는다 — 비밀값·토큰을 positional 로 잘못 넘긴 경우
        // 짧은 값은 통째로 노출되므로 개수와 글자 수만 알려 준다.
        const lengths = excessArgs.map((a) => `${[...a].length}자`).join(", ");
        process.stderr.write(
          `[${tool.name}] positional 인자는 UUID id 만 지원합니다 — ` +
            `본문은 --content, 검색어는 --query 를 사용하세요.${arrayHint} ` +
            `(초과 인자 ${excessArgs.length}개, 길이: ${lengths} — 값은 표시하지 않음)\n`,
        );
        process.exit(ExitCode.InputError);
      }

      // commander 가 positional [id] 에 바인딩한 값 (id 를 positional 로 받는 명령만)
      const positionalId: unknown = positionalKeys.has("id")
        ? positionalValues[0]
        : undefined;

      // 배열 옵션 값 바로 뒤의 positional id 거부 — 배열 옵션이 1회 1값이 되면서
      // `update --related-ids <A> <B> --content x` 의 UUID `<B>` 가 [id] 로 바인딩돼 다른 메모리를
      // relatedIds=[A] 로 수정하고 exit 0 으로 끝나던 회귀를 막는다(variadic 시절에는 `<B>` 가 배열에 흡수돼
      // id 누락 exit 2 였다). `--related-ids=<A> <B>` 도 같다. UUID 검사보다 먼저 해 id 가 UUID 든 아니든
      // 같은 안내를 주고, 원격/로컬 분기(JSON 입력 해석·API 호출·핸들러) 전에 exit 2 로 끝낸다.
      // 원본 토큰 순서는 부모(program)의 args(`[하위 명령 이름, ...원본 토큰]`)에서 읽는다.
      if (typeof positionalId === "string" && positionalId !== "") {
        const parentArgs = command.parent?.args ?? [];
        const subTokens = parentArgs[0] === command.name() ? parentArgs.slice(1) : [];
        const arrayFlag = findArrayFlagBeforeFirstOperand(command, subTokens);
        if (arrayFlag !== undefined) {
          process.stderr.write(
            `[${tool.name}] 배열 옵션(${arrayFlag}) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다 — ` +
              `배열 옵션은 1회에 값 1개만 받습니다. 배열 값은 쉼표로 구분(${arrayFlag} a,b)하고 ` +
              `id 는 하위 명령 바로 뒤(${cmdName} <id> …)에 두세요. ` +
              `(id 자리 인자 길이: ${[...positionalId].length}자 — 값은 표시하지 않음)\n`,
          );
          process.exit(ExitCode.InputError);
        }
      }

      // positional id 는 UUID 만 받는다 — UUID 가 아닌 값이 [id] 자리에 들어오면(배열 값 바로 뒤 인자는 위 검사가
      // 먼저 거른다) JSON 입력 id 가 덮어써 조용히 버려지거나(exit 0) 원격은 서버 검증까지 API 를 부르므로,
      // Zod·서버 검증을 기다리지 않고 원격/로컬 분기 전에 exit 2 로 막는다. 값은 초과 인자와 같이 표시하지 않는다.
      // 빈 문자열("")은 초과 인자와 같은 규칙으로 없는 것으로 보고 Zod 검증에 맡긴다.
      if (
        typeof positionalId === "string" &&
        positionalId !== "" &&
        !POSITIONAL_ID_SCHEMA.safeParse(positionalId).success
      ) {
        process.stderr.write(
          `[${tool.name}] positional id 는 UUID 여야 합니다 — UUID 가 아닌 인자가 id 자리에 들어왔습니다.` +
            `${arrayHint} (길이: ${[...positionalId].length}자 — 값은 표시하지 않음)\n`,
        );
        process.exit(ExitCode.InputError);
      }

      const globalOpts = command.optsWithGlobals() as Record<string, unknown>;
      // --field 는 단일 값 추출 의도이므로 --json 보다 우선 (조합 시 field 가 효과)
      // globalOpts.json 은 root-level 부울(true) / 서브커맨드 값 없는 --json(true) /
      // deprecated --json <src>(문자열) 모두 truthy → JSON 출력 모드로 동작.
      const mode: OutputMode = globalOpts.field
        ? "field"
        : globalOpts.json
          ? "json"
          : globalOpts.quiet
            ? "quiet"
            : "text";
      const formatOpts = {
        mode,
        field:
          typeof globalOpts.field === "string"
            ? (globalOpts.field as string)
            : undefined,
        compact: Boolean(globalOpts.compact),
      };

      // JSON 입력 소스 해석 — --input <src> 우선, deprecated --json <src> 폴백.
      // cmdOpts.json === true(값 없는 --json)는 JSON "출력" 플래그로 간주되어
      // 위 mode 판정에서 이미 처리되므로 여기서는 문자열만 입력으로 취급한다.
      const jsonSrcArg: string | undefined =
        typeof cmdOpts.input === "string"
          ? (cmdOpts.input as string)
          : typeof cmdOpts.json === "string"
            ? (cmdOpts.json as string)
            : undefined;
      if (typeof cmdOpts.input !== "string" && typeof cmdOpts.json === "string") {
        // deprecated 별칭 사용 안내 (stdout 오염 방지를 위해 stderr 로만 출력)
        process.stderr.write(
          "[zime-memory] 경고: 서브커맨드 --json <src> 는 deprecated 입니다. --input <src> 를 사용하세요.\n",
        );
      }

      try {
        // thin client 분기: 화이트리스트 도구 + ZIME_REMOTE 활성화이면 mac mini API 에 위임.
        // 평가 순서 중요 — 화이트리스트 체크를 먼저 수행해야 원격 대상이 아닌 로컬 전용
        // 도구가 isRemoteEnabled() 의 P2-4 fail-fast(env 불완전 시 exit 2)에 휘말리지 않고
        // env 완전/불완전과 무관하게 일관되게 로컬 실행을 보존한다.
        if (REMOTE_ENABLED_TOOLS.has(tool.name) && isRemoteEnabled()) {
          // positional + cliOpts + json 을 merged args 로 조립하기 전에 raw opts 그대로 전달.
          // 서버 측에서 동일한 Zod 스키마로 재검증하므로 여기서는 병합만 수행.
          const rawPositionalMap: Record<string, unknown> = {};
          const posKeysEarly = [...positionalKeys];
          for (let i = 0; i < posKeysEarly.length; i++) {
            const v = (rawArgs.slice(0, rawArgs.length - 2) as unknown[])[i];
            if (v !== undefined) rawPositionalMap[posKeysEarly[i]] = v;
          }
          let remoteJsonInput: unknown | null = null;
          // --input 우선 + deprecated --json 폴백으로 해석된 JSON 입력 소스 사용
          if (jsonSrcArg !== undefined) {
            remoteJsonInput = await parseJsonArg(jsonSrcArg);
          }
          // positional id 와 JSON id 동시 지정 거부 — API 호출 전에 막는다 (merge 에서 positional 이 버려짐)
          exitOnIdConflict(tool.name, positionalId, remoteJsonInput, arrayHint);
          // --json/--input 은 스키마 키가 아니므로 원격 전달 opts 에서 제거
          const { json: _rj, input: _ri, ...remoteRestOpts } = cmdOpts;
          void _rj;
          void _ri;
          const remoteUserOpts: Record<string, unknown> = {};
          const hasSourceApiRemote =
            typeof (command as { getOptionValueSource?: unknown })
              .getOptionValueSource === "function";
          for (const [k, v] of Object.entries(remoteRestOpts)) {
            if (hasSourceApiRemote) {
              if (command.getOptionValueSource(k) === "default") continue;
            }
            remoteUserOpts[k] = v;
          }
          const remoteMerged = mergeInputs(
            normalizeOptionKeys(remoteUserOpts, schemaKeys),
            remoteJsonInput,
            null,
            rawPositionalMap,
          );
          assertRemoteArgsAllowed(tool.name, remoteMerged);
          // D1: 원격 download 는 urlOnly 를 명시하지 않으면 API 경유 base64(urlOnly:false)로 받는다 — presigned URL 의 호스트는
          // 서버 내부 MinIO 주소(zime-memory-minio:9000)라 API 포트만 터널로 닿는 원격 클라이언트에서 열리지 않는다(MinIO 비노출 유지).
          // --url-only·--no-url-only·JSON urlOnly 를 명시하면 그대로 보낸다(상한 미적용). 로컬 모드는 스키마 기본값(true) 그대로다.
          // 이 기본 경로에만 크기 상한(ZIME_DOWNLOAD_MAX_BYTES, 기본 20MB)을 둔다 — 값 검증은 요청 전에 한다(잘못되면 exit 2).
          const downloadMaxBytes =
            tool.name === "memory_download" && remoteMerged.urlOnly === undefined ? parseDownloadMaxBytes() : undefined;
          if (downloadMaxBytes !== undefined) {
            remoteMerged.urlOnly = false;
          }
          // includeJira 는 boolean 만 받는다 — 원격 모드는 여기서 zod 검증을 하지 않고 구버전 API 는
          // 이 키를 조용히 버리므로(HTTP 200) API 버전과 무관하게 호출 전에 입력 오류(exit 2)로 막는다
          if (hasInvalidIncludeJira(tool.name, remoteMerged)) {
            process.stderr.write(
              `[${tool.name}] includeJira 는 true/false 불리언만 허용합니다 ` +
                "(문자열 \"false\"·숫자·null 거부) — --no-include-jira 또는 JSON false 를 쓰세요.\n",
            );
            process.exit(ExitCode.InputError);
          }
          // bulk-delete 빈 필터(C1)·값이 모두 공백인 태그 필터(RF15)는 API 스키마만 막는다 — 구버전 API 는 `--tags ,`·JSON `tags: []` 로 store 전체를
          // 영구 삭제하므로(RF1) API 버전과 무관하게 호출 전에 스키마와 같은 판정·문구로 거부한다(로컬과 같은 "입력 검증 실패" 머리말·exit 2, 본문 불변).
          const bulkDeleteRejection = tool.name === "memory_bulk_delete" ? bulkDeleteFilterRejection(remoteMerged) : null;
          if (bulkDeleteRejection !== null) {
            process.stderr.write(`[${tool.name}] 입력 검증 실패: ${bulkDeleteRejection}\n`);
            process.exit(ExitCode.InputError);
          }
          // D7 혼합 버전: 구 API 는 memory_update 의 description 을 zod strip 으로 조용히 버린다(HTTP 200, 다른 필드만 반영).
          // includeJira 가드처럼 호출 전에 막되, 신·구 API 버전 문자열이 같아 부작용 없는 스키마 탐침으로 지원 여부를 확인한다.
          if (
            tool.name === "memory_update" &&
            remoteMerged.description !== undefined &&
            !(await remoteSupportsUpdateDescription())
          ) {
            process.stderr.write(
              `[${tool.name}] 연결된 API 가 description(images/files 검색 텍스트) 수정을 지원하지 않습니다 — 구버전 API 는 이 값을 ` +
                "조용히 버립니다. API 를 먼저 갱신한 뒤 다시 실행하세요(update 요청은 보내지 않았습니다).\n",
            );
            process.exit(ExitCode.InputError);
          }
          // includeJira:false 인 general·all 검색이면 구버전 API 가 돌려준 jira 결과도 출력 직전에 제거한다(jiraGuard.ts).
          // compact 응답은 store 가 없어 거를 수 없으므로 compact:true 만 빼고 전체 형태로 받아 CLI 가 줄인다(그 밖의 값은 서버가 검증).
          const jiraGuard = jiraGuardActive(tool.name, remoteMerged);
          const wantCompact = jiraGuard && remoteMerged.compact === true;
          const requestArgs = wantCompact ? withoutKey(remoteMerged, "compact") : remoteMerged;
          // D1 크기 상한: 기본 base64 경로는 먼저 urlOnly:true 로 메타(fileSize)만 받는다. CLI 에서 판단하는 이유 — 메타 조회는
          // 모든 API 버전에 있고, 구 API 는 새 상한 인자를 모르는 키로 버려 API 쪽 상한은 혼합 버전에서 보호하지 못한다.
          // 메타가 오류면 그 응답으로 끝내고, fileSize 가 없으면(판단 불가) 기존처럼 받는다. 넘으면 바이트 없이 exit 2(413 과 같은 분류).
          if (downloadMaxBytes !== undefined) {
            const metaRaw = await callRemoteToolRaw(tool.name, { ...requestArgs, urlOnly: true });
            const metaResp = toRemoteToolResponse(metaRaw);
            if (metaResp.isError) {
              return await writeResponseAndExit(
                tool.name,
                metaResp,
                formatOpts,
                formatOpts.mode === "text" ? JSON.stringify(unwrapMcpEnvelope(metaRaw)) : undefined,
              );
            }
            const meta = unwrapMcpEnvelope(metaRaw);
            const metadata = meta && typeof meta === "object"
              ? meta as { fileSize?: unknown; presignedUrl?: unknown }
              : {};
            const { fileSize, presignedUrl } = metadata;
            if (typeof fileSize === "number" && fileSize > downloadMaxBytes) {
              const urlHint = presignedUrl ? " · --url-only(presigned URL — 서버 내부망에서만 열림)" : "";
              await writeStderr(
                `[${tool.name}] 파일 크기 ${fileSize} bytes 가 원격 기본 다운로드 상한 ${downloadMaxBytes} bytes ` +
                  "(ZIME_DOWNLOAD_MAX_BYTES, 기본 20MB)를 넘어 base64 로 받지 않았습니다. 대안: ZIME_DOWNLOAD_MAX_BYTES" +
                  "(필요하면 ZIME_API_TIMEOUT_MS 도)를 올려 다시 실행 · --no-url-only 명시(상한 미적용)" +
                  urlHint + ".\n",
              );
              process.exit(ExitCode.InputError);
            }
          }
          // 서버는 핸들러 에러도 HTTP 200 + isError envelope 로 돌려주므로 원형을 받아
          // 로컬 모드와 같은 출력 모드(--field/-q/--json/--compact)·종료 코드를 적용한다.
          const fetchedRaw = await callRemoteToolRaw(tool.name, requestArgs);
          let droppedJira = 0;
          const remoteRaw = jiraGuard
            ? stripJiraSearchEnvelope(fetchedRaw, wantCompact, (count) => {
                droppedJira = count;
              })
            : fetchedRaw;
          // 구버전 API 가 jira 결과를 섞어 줘 CLI 가 지웠으면 결과가 --limit 보다 적을 수 있음을 stderr 1줄로 알린다(RF14).
          // stdout·종료 코드는 바꾸지 않는다 — 신규 API 는 jira 를 아예 부르지 않아 이 경고가 나오지 않는다.
          if (droppedJira > 0) {
            await writeStderr(
              `[${tool.name}] 경고: API 가 includeJira:false 를 무시하고 섞어 준 jira 결과 ${droppedJira}건을 CLI 가 제거했습니다 — ` +
                "결과가 --limit 보다 적을 수 있습니다(includeJira 를 반영한 API 로 갱신 필요).\n",
            );
          }
          // await 필수 — stdout flush 후 종료하며, 실패(rejection)는 아래 catch 로 보낸다
          return await writeResponseAndExit(
            tool.name,
            toRemoteToolResponse(remoteRaw),
            formatOpts,
            // 기본(text) 모드는 하위 호환 — unwrap 된 페이로드의 1줄 JSON 을 그대로 출력
            formatOpts.mode === "text"
              ? JSON.stringify(unwrapMcpEnvelope(remoteRaw))
              : undefined,
          );
        }

        // positional → 객체
        const positionalMap: Record<string, unknown> = {};
        const posKeys = [...positionalKeys];
        for (let i = 0; i < posKeys.length; i++) {
          const v = positionalValues[i];
          if (v !== undefined) positionalMap[posKeys[i]] = v;
        }

        // JSON 입력 처리 — --input <src> 우선, deprecated --json <src> 폴백
        let jsonInput: unknown | null = null;
        if (jsonSrcArg !== undefined) {
          jsonInput = await parseJsonArg(jsonSrcArg);
        }
        // positional id 와 JSON id 동시 지정 거부 — 핸들러 실행 전에 막는다 (merge 에서 positional 이 버려짐)
        exitOnIdConflict(tool.name, positionalId, jsonInput, arrayHint);

        // stdin auto-detect 제거 (Apr 2026): isTTY=false 만으로 stdin 감지 시 ssh
        // non-interactive 환경에서 EOF 안 받고 hang. 사용자가 stdin 사용 의도면
        // 반드시 --input - (또는 deprecated --json -) 명시. parseJsonArg("-") 가 stdin 을 처리한다.
        const stdinInput: unknown | null = null;

        // cliFlags 에서 --json/--input 은 제거 (스키마 키 아님)
        const { json: _j, input: _i, ...restCmdOpts } = cmdOpts;
        void _j;
        void _i;
        // commander 가 채운 default 값은 cliFlags 에서 제외 — stdin/JSON 값 보존.
        // 사용자가 실제 명시한 source ("cli"/"env"/"config"/"implied") 만 유지하고,
        // "default" source 인 키는 Zod default 가 처리하도록 통과시킨다.
        const userProvidedOpts: Record<string, unknown> = {};
        const hasSourceApi =
          typeof (command as { getOptionValueSource?: unknown })
            .getOptionValueSource === "function";
        for (const [k, v] of Object.entries(restCmdOpts)) {
          if (hasSourceApi) {
            const source = command.getOptionValueSource(k);
            // commander 12.x 의 OptionValueSource 는 LiteralUnion<...|"default"|"cli"|"env"|"config"|"implied", string>
            // 미래 확장 가능성에 대비, 명시적으로 "default" 만 제외 (다른 source 는 유지).
            if (source === "default") continue;
          }
          userProvidedOpts[k] = v;
        }
        const cliFlags = normalizeOptionKeys(userProvidedOpts, schemaKeys);

        const merged = mergeInputs(
          cliFlags,
          jsonInput,
          stdinInput,
          positionalMap,
        );

        const parsed = await tool.schema.safeParseAsync(merged);
        if (!parsed.success) {
          process.stderr.write(
            `[${tool.name}] 입력 검증 실패:\n${parsed.error.message}\n`,
          );
          process.exit(ExitCode.InputError);
        }

        const resp = (await tool.handler(parsed.data)) as ToolResponse;
        return await writeResponseAndExit(tool.name, resp, formatOpts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[${tool.name}] ${message}\n`);
        // stdout 쓰기 실패(ENOSPC·EIO 등, EPIPE 는 writeStdout 이 이미 허용)는 출력이 불완전하므로
        // 응답 성공 여부·오류 코드 키워드와 무관하게 exit 1 — 메시지 재분류(3/2)를 타지 않게 먼저 끝낸다
        if (err instanceof StdoutWriteError) {
          process.exit(ExitCode.HandlerError);
        }
        // 원격 호출 실패는 응답 본문 전체의 키워드가 아닌 실패 종류·HTTP 상태·서버 message 로 종료 코드를 정한다
        // (HTTP 400/401/403/413·설정 오류 → 2, 500 handler_threw 는 서버 message 판정 3/1,
        //  502/503/504·네트워크·timeout → 3, 그 외 HTTP → 1)
        if (err instanceof RemoteCallError) {
          process.exit(remoteCallExitCode(err));
        }
        if (classifyConnectionError(err)) {
          process.exit(ExitCode.ConnectionError);
        }
        if (message.includes("ZodError") || message.includes("검증 실패")) {
          process.exit(ExitCode.InputError);
        }
        process.exit(ExitCode.HandlerError);
      }
    });
  }
}

// z import 이 빌드 후에도 살아있도록 보존 (트리쉐이킹 방지)
void z;
