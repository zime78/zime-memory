/**
 * CLI 출력 포매터
 * ToolResponse(JSON 페이로드)를 사용자 선택 모드로 렌더링한다.
 */

import type { ToolResponse } from "../utils/response.js";

/** 출력 모드 */
export type OutputMode = "text" | "json" | "quiet" | "field";

/** formatResponse 옵션 */
export interface FormatOptions {
  /** 렌더링 모드 */
  mode: OutputMode;
  /** field 모드에서 사용할 점 경로 (예: `memories.0.id`) */
  field?: string;
  /** json 모드에서 compact(1줄) 출력 여부 */
  compact?: boolean;
}

/**
 * ToolResponse 의 content[0].text 를 JSON.parse 하여 원본 페이로드를 추출한다.
 * `jsonResponse()` / `errorResponse()` 가 항상 JSON 문자열을 넣는다는 전제 사용.
 *
 * @param resp - 도구 핸들러 응답
 * @returns 파싱된 객체 (실패 시 원본 text 문자열)
 */
export function extractPayload(resp: ToolResponse): unknown {
  const text = resp.content?.[0]?.text ?? "";
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * 점 경로로 객체에서 값을 추출한다.
 * 배열 인덱스와 객체 키를 모두 지원한다.
 *
 * @param obj - 시작 객체
 * @param path - `memories.0.id` 형태의 점 경로
 */
function getByPath(obj: unknown, path: string): unknown {
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(p);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
      continue;
    }
    if (typeof cur === "object") {
      cur = (cur as Record<string, unknown>)[p];
      continue;
    }
    return undefined;
  }
  return cur;
}

/**
 * quiet 모드에서 사용할 핵심 필드를 휴리스틱으로 선택한다.
 * 우선순위: id → path → objectKey → success → 전체 stringify
 */
function pickQuietField(payload: unknown): string {
  if (payload == null) return "";
  if (typeof payload !== "object") return String(payload);
  const obj = payload as Record<string, unknown>;
  const candidates = ["id", "path", "objectKey", "snapshotPath", "bucket"];
  for (const key of candidates) {
    if (obj[key] != null) return String(obj[key]);
  }
  if (obj.success != null) return String(obj.success);
  return JSON.stringify(obj);
}

/**
 * 사람이 읽기 좋은 요약 형태로 페이로드를 렌더링한다.
 * message 필드가 있으면 최우선, 없으면 id/count/summary 등 휴리스틱 적용.
 */
function renderText(payload: unknown): string {
  if (payload == null) return "";
  if (typeof payload !== "object") return String(payload);
  const obj = payload as Record<string, unknown>;

  // 에러 응답
  if (obj.success === false && typeof obj.error === "string") {
    return `ERROR: ${obj.error}`;
  }

  const lines: string[] = [];
  if (typeof obj.message === "string") {
    lines.push(obj.message);
  }
  if (obj.id != null && !lines.some((l) => l.includes(String(obj.id)))) {
    lines.push(`id: ${obj.id}`);
  }
  if (typeof obj.count === "number") {
    lines.push(`count: ${obj.count}`);
  }
  if (Array.isArray(obj.memories)) {
    lines.push(`memories: ${obj.memories.length}건`);
  }
  if (Array.isArray(obj.results)) {
    lines.push(`results: ${obj.results.length}건`);
  }

  // 어떤 요약도 잡히지 않으면 JSON pretty 로 폴백
  if (lines.length === 0) {
    return JSON.stringify(obj, null, 2);
  }
  return lines.join("\n");
}

/**
 * 지정된 모드로 ToolResponse 를 문자열로 렌더링한다.
 *
 * @param resp - 도구 핸들러 응답
 * @param opts - 렌더링 옵션
 * @returns stdout 에 쓸 문자열 (마지막 개행 미포함)
 */
export function formatResponse(
  resp: ToolResponse,
  opts: FormatOptions,
): string {
  const payload = extractPayload(resp);

  switch (opts.mode) {
    case "json": {
      if (typeof payload === "string") return payload;
      return opts.compact
        ? JSON.stringify(payload)
        : JSON.stringify(payload, null, 2);
    }
    case "quiet":
      return pickQuietField(payload);
    case "field": {
      if (!opts.field) {
        throw new Error("--field 모드에는 경로가 필요합니다");
      }
      const value = getByPath(payload, opts.field);
      if (value == null) return "";
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
    }
    case "text":
    default:
      return renderText(payload);
  }
}
