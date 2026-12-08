/**
 * jira-mem federated 서비스 (옵션)
 * 외부 jira-mem-api 컨테이너의 벡터 검색/저장을 운영 zime-memory에 통합한다.
 * JIRA_MEM_ENABLED=false 또는 API 키 미설정 시 모든 함수가 안전하게 no-op 동작한다.
 *
 * - 검색(read): jira-mem-api 장애·타임아웃 시 빈 배열을 반환하여(throw 안 함) 운영 검색이 죽지 않게 한다.
 * - 저장(write): graceful degrade 금지. 비200/타임아웃/오류 시 throw 하여 호출자가 실패를
 *   사용자에게 노출하도록 한다. 쓰기를 조용히 삼키면 데이터 유실(silent data loss)이 되기 때문이다.
 */

import type { FilterOptions } from "./qdrantService.js";
import { config } from "../config.js";
import { error as logError } from "../utils/logger.js";

/** jira-mem 검색 호출 타임아웃 (ms) — 운영 검색 응답성 보호 */
const JIRA_MEM_TIMEOUT_MS = 800;

/**
 * jira-mem 저장 호출 타임아웃 (ms).
 * 저장은 bge-m3 임베딩 생성을 동반하므로 검색(800ms)보다 길게 둔다.
 */
const JIRA_MEM_SAVE_TIMEOUT_MS = 15000;

/**
 * jira-mem-api memory_search 의 limit 상한 (Zod 스키마 max=20).
 * over-fetch(limit*4)가 이 값을 넘으면 jira-mem이 400(schema_validation)을 반환하므로
 * 요청 limit을 이 상한으로 cap 하여 federated 검색이 죽지 않게 한다.
 */
const JIRA_MEM_MAX_LIMIT = 20;

/** jira-mem federated 검색 활성화 여부 확인 */
export function isJiraMemEnabled(): boolean {
  return config.jiraMem.enabled;
}

/** jira-mem 검색 결과 항목 타입 (storeRouter 병합 형식과 호환) */
export interface JiraMemSearchResult {
  id: string | number;
  score: number | null;
  store: "jira";
  matchType: "vector";
  payload: Record<string, unknown> | null;
}

/**
 * jira-mem-api 응답 envelope에서 results 배열을 추출한다.
 * jira-mem-api는 MCP 도구 형식 `{ content: [{ type: "text", text: "<json>" }] }`로 응답하며,
 * 내부 text를 JSON.parse 하면 `{ query, store, resultCount, results: [...] }` 구조가 된다.
 * envelope가 아닌 평문 `{ results: [...] }` 형식도 안전하게 처리한다.
 */
function extractResults(body: unknown): Array<Record<string, unknown>> {
  if (!body || typeof body !== "object") return [];

  // 1) 평문 형식 — { results: [...] }
  const direct = (body as { results?: unknown }).results;
  if (Array.isArray(direct)) return direct as Array<Record<string, unknown>>;

  // 2) MCP envelope 형식 — { content: [{ type: "text", text: "<json>" }] }
  const content = (body as { content?: unknown }).content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = (part as { text?: unknown })?.text;
      if (typeof text === "string") {
        try {
          const parsed = JSON.parse(text) as { results?: unknown };
          if (Array.isArray(parsed.results)) {
            return parsed.results as Array<Record<string, unknown>>;
          }
        } catch {
          /* text가 JSON이 아니면 무시 */
        }
      }
    }
  }
  return [];
}

/**
 * jira-mem 검색이 지키지 못하는 운영 필터가 있는지 판정한다 (D3).
 * jira-mem 요청 본문은 query·limit 뿐이라 jira 결과는 tags·category·priority·날짜·pinned·sourceType 필터를 거치지 않는다.
 * status 는 jira-mem 쪽 기본 검색이 published 만 돌려주므로 "published" 만 지켜진다고 본다(draft 지정은 못 지킴).
 * 빈 태그 목록은 운영 검색(buildFilter)에서도 필터가 아니므로 필터 없음으로 본다.
 *
 * @param filterOptions - 운영 검색 필터
 * @returns jira 결과가 어길 수 있는 필터가 하나라도 있으면 true
 */
export function hasJiraUnsupportedFilter(filterOptions?: FilterOptions): boolean {
  if (!filterOptions) return false;
  const { category, tags, priority, fromDate, toDate, status, pinned, sourceType } = filterOptions;
  return (
    category !== undefined ||
    priority !== undefined ||
    fromDate !== undefined ||
    toDate !== undefined ||
    sourceType !== undefined ||
    pinned !== undefined ||
    (tags !== undefined && tags.length > 0) ||
    (status !== undefined && status !== "published")
  );
}

/**
 * jira-mem-api에 federated 검색을 요청한다.
 * @param query 검색 쿼리 문자열
 * @param limit 최종 병합 후 필요한 결과 수 (실제 요청은 limit*4 over-fetch — 병합 시 상위 독식/누락 방지)
 * @param filterOptions 운영 검색 필터 — jira-mem 이 지키지 못하는 필터가 있으면 요청하지 않고 빈 배열(D3)
 * @returns store="jira" 결과 배열. 실패/타임아웃/비200·미지원 필터 시 빈 배열(throw 안 함).
 *
 * MVP: query 문자열을 전달하면 jira-mem이 동일 bge-m3 모델로 재임베딩한다.
 * TODO(후속 최적화): 운영측에서 이미 생성한 vector를 직접 전달하여 jira-mem 재임베딩 비용 제거.
 */
export async function searchJiraMem(
  query: string,
  limit: number,
  filterOptions?: FilterOptions,
): Promise<JiraMemSearchResult[]> {
  if (!isJiraMemEnabled()) return [];
  /* D3: 필터를 어기는 jira 결과가 섞이지 않도록, 필터가 있으면 jira 병합 자체를 건너뛴다(general·all 검색 공통) */
  if (hasJiraUnsupportedFilter(filterOptions)) return [];

  // over-fetch: 병합 후 상위가 jira 결과에 독식되거나 누락되는 것을 방지.
  // 단, jira-mem-api limit 상한(20)을 넘으면 400을 반환하므로 cap 한다.
  const overFetchLimit = Math.min(limit * 4, JIRA_MEM_MAX_LIMIT);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_search`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, limit: overFetchLimit }),
      signal: controller.signal,
    });

    if (!res.ok) {
      logError(`jira-mem 검색 비200 응답: ${res.status}`);
      return [];
    }

    const body = (await res.json()) as unknown;
    const results = extractResults(body);

    return results.map((r) => {
      const { id, score, ...rest } = r;
      return {
        id: (id as string | number) ?? "",
        score: typeof score === "number" ? score : null,
        store: "jira" as const,
        matchType: "vector" as const,
        // jira-mem이 돌려준 나머지 필드(title, content, category, tags, priority, pinned, createdAt 등)를 payload로 보존
        payload: { ...rest, store: "jira" } as Record<string, unknown>,
      };
    });
  } catch (err) {
    // 타임아웃(AbortError) 포함 모든 실패는 graceful degrade — 빈 배열 반환
    logError(`jira-mem 검색 실패 (graceful degrade): ${err}`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** jira-mem 저장 입력 (memorySave에서 전달받는 필드 — undefined는 전송 시 생략) */
export interface SaveJiraMemInput {
  /** 저장할 본문 (필수) */
  content: string;
  /** 제목 (선택) */
  title?: string;
  /** 태그 목록 (선택) */
  tags?: string[];
  /** 카테고리 (선택) */
  category?: string;
  /** 우선순위 (선택) */
  priority?: string;
}

/** jira-mem 저장 결과 — 적재된 메모리 id 를 호출자에게 돌려준다 */
export interface SaveJiraMemResult {
  /** jira_issues collection 에 적재된 메모리 id */
  id: string;
}

/**
 * jira-mem-api 의 memory_save 응답 envelope 에서 저장된 id 를 추출한다.
 * jira-mem-api(=zime-memory 동일 코드)는 MCP 도구 형식
 * `{ content: [{ type: "text", text: "<json>" }] }` 로 응답하며,
 * 내부 text 를 JSON.parse 하면 `{ success, id, store, ... }` 구조가 된다.
 * envelope 가 아닌 평문 `{ id: "..." }` 형식도 안전하게 처리한다.
 * @returns 추출된 id 문자열. 추출 실패 시 null.
 */
function extractSavedId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;

  // 1) 평문 형식 — { id: "..." }
  const directId = (body as { id?: unknown }).id;
  if (typeof directId === "string" && directId.length > 0) return directId;

  // 2) MCP envelope 형식 — { content: [{ type: "text", text: "<json>" }] }
  const content = (body as { content?: unknown }).content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = (part as { text?: unknown })?.text;
      if (typeof text === "string") {
        try {
          const parsed = JSON.parse(text) as { id?: unknown };
          if (typeof parsed.id === "string" && parsed.id.length > 0) {
            return parsed.id;
          }
        } catch {
          /* text 가 JSON 이 아니면 무시 */
        }
      }
    }
  }
  return null;
}

/**
 * jira-mem-api 에 메모리를 저장한다 (지라 이슈 하이브리드 라우팅의 write 경로).
 *
 * jira-mem-api 는 zime-memory 동일 코드를 `COLLECTION_NAME=jira_issues` env 로 띄운 인스턴스이므로,
 * 여기서는 `store: "general"` 로 전송해도 jira-mem 측 env 에 의해 jira_issues collection 에 적재된다.
 *
 * ⚠️ 검색과 달리 graceful degrade 하지 않는다. 비200/타임아웃/네트워크 오류는 모두 throw 하여
 *    호출자가 사용자에게 실패를 노출하도록 한다(쓰기 무음 삼킴 = 데이터 유실 방지).
 *
 * @param input content(필수) + title/tags/category/priority.
 *   tags/category/priority 는 zod .default()가 적용되어 호출 시점에는 항상 값이 존재한다.
 *   `if (x !== undefined)` 가드는 무해하지만 실질적으로 이 필드들은 항상 body에 포함된다.
 * @returns jira_issues 에 적재된 메모리 id
 * @throws jira-mem 비활성, 비200 응답, 타임아웃(AbortError), id 추출 실패 시
 */
export async function saveJiraMem(input: SaveJiraMemInput): Promise<SaveJiraMemResult> {
  if (!isJiraMemEnabled()) {
    throw new Error("jira-mem federated 가 비활성 상태입니다 (JIRA_MEM_ENABLED/API_KEY 확인).");
  }

  // undefined 필드는 body 에서 제외한다 — jira-mem 측 기본값/스키마와 충돌 방지.
  const body: Record<string, unknown> = { content: input.content, store: "general" };
  if (input.title !== undefined) body.title = input.title;
  if (input.tags !== undefined) body.tags = input.tags;
  if (input.category !== undefined) body.category = input.category;
  if (input.priority !== undefined) body.priority = input.priority;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_SAVE_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_save`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`jira-mem 저장 비200 응답: ${res.status} ${detail}`.trim());
    }

    const parsed = (await res.json()) as unknown;
    const id = extractSavedId(parsed);
    if (!id) {
      throw new Error("jira-mem 저장 응답에서 id 를 추출하지 못했습니다.");
    }

    return { id };
  } catch (err) {
    // 검색과 달리 throw — 호출자(memorySave)가 errorResponse 로 사용자에게 노출한다.
    logError(`jira-mem 저장 실패: ${err}`);
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// FULL CRUD federation — get / update / delete / hard-purge
//
// 검색(read)과 달리 CRUD read/write 는 모두 graceful degrade 하지 않고 throw 한다.
// jira store 에 대한 조회/수정/삭제는 운영 qdrant(memories collection)가 아니라
// jira-mem-api(jira_issues collection)가 단일 진실 소스이므로, 장애를 빈 결과로 삼키면
// "false not-found"(존재하는데 없다고 응답) 또는 데이터 유실로 이어진다.
// 따라서 비200/타임아웃/파싱불가 시 throw 하여 호출자(memoryGet/Update/Delete/HardPurge)가
// errorResponse 로 사용자에게 그대로 노출하도록 한다.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * jira-mem-api 응답 envelope 에서 내부 JSON 객체를 추출한다.
 * jira-mem-api(=zime-memory 동일 코드)는 MCP 도구 형식
 * `{ content: [{ type: "text", text: "<json>" }], isError? }` 로 응답하며,
 * 내부 text 를 JSON.parse 하면 실제 페이로드 객체가 된다.
 * envelope 가 아닌 평문 객체 형식도 안전하게 그대로 반환한다.
 * @returns 파싱된 내부 객체. 추출/파싱 실패 시 null.
 */
function extractEnvelopeObject(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object") return null;

  // 1) MCP envelope 형식 — { content: [{ type: "text", text: "<json>" }] }
  const content = (body as { content?: unknown }).content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const text = (part as { text?: unknown })?.text;
      if (typeof text === "string") {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") {
            return parsed as Record<string, unknown>;
          }
        } catch {
          /* text 가 JSON 이 아니면 무시 */
        }
      }
    }
    return null;
  }

  // 2) 평문 객체 형식 — { id, success, ... } 등을 그대로 사용
  return body as Record<string, unknown>;
}

/**
 * jira-mem-api 응답이 not-found(또는 에러)인지 판정한다.
 * jira-mem-api 는 not-found 시 `{ content:[{text:'{"success":false,"error":...}'}], isError:true }` 로
 * 응답한다(GATE 라이브 프로브에서 확인). 내부 객체의 `success===false` 또는 envelope `isError===true`,
 * 또는 inner.error 존재를 not-found 신호로 본다.
 * @returns not-found/에러면 true
 */
function isJiraMemNotFound(body: unknown, inner: Record<string, unknown> | null): boolean {
  const envelopeError = !!(body && typeof body === "object" && (body as { isError?: unknown }).isError === true);
  const innerFailed = !!inner && (inner.success === false || typeof inner.error === "string");
  return envelopeError || innerFailed;
}

/** jira-mem get 결과 — 조회된 메모리 페이로드(있을 때) */
export interface GetJiraMemResult {
  /** 조회 성공 여부 (false 면 not-found) */
  found: boolean;
  /** 조회된 메모리 페이로드 (found=false 면 null). store:"jira" 가 주입된다. */
  payload: Record<string, unknown> | null;
}

/**
 * jira-mem-api 에서 단일 메모리를 ID 로 조회한다 (jira store read 경로).
 *
 * ⚠️ 운영 memories collection 은 절대 조회하지 않는다. jira 아이템은 jira_issues collection 에만
 *    존재하므로 운영 qdrant 를 보면 항상 not-found(=false not-found)가 된다.
 *
 * @param id 조회할 메모리 UUID
 * @returns found + payload. not-found 는 found:false 로 정상 반환(throw 안 함).
 * @throws jira-mem 비활성, 비200(404 제외 — 404 는 not-found 로 처리), 타임아웃, 파싱 불가 시
 */
export async function getJiraMem(id: string): Promise<GetJiraMemResult> {
  if (!isJiraMemEnabled()) {
    throw new Error("jira-mem federated 가 비활성 상태입니다 (JIRA_MEM_ENABLED/API_KEY 확인).");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_SAVE_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_get`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id, store: "general" }),
      signal: controller.signal,
    });

    /* jira-mem-api 는 not-found 도 HTTP 200 + isError envelope 로 응답하므로 res.ok 가 true 다.
     * 진짜 비200(인증 실패/서버 오류)만 throw 하고, 200 응답은 envelope 내용으로 found 판정한다. */
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`jira-mem 조회 비200 응답: ${res.status} ${detail}`.trim());
    }

    const body = (await res.json()) as unknown;
    const inner = extractEnvelopeObject(body);
    if (isJiraMemNotFound(body, inner)) {
      return { found: false, payload: null };
    }
    if (!inner) {
      throw new Error("jira-mem 조회 응답을 파싱하지 못했습니다.");
    }
    return { found: true, payload: { ...inner, store: "jira" } };
  } catch (err) {
    logError(`jira-mem 조회 실패: ${err}`);
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** jira-mem update 입력 필드 (undefined 는 전송 시 생략) */
export interface UpdateJiraMemFields {
  content?: string;
  title?: string;
  tags?: string[];
  category?: string;
  priority?: string;
  source?: string;
  status?: string;
}

/** jira-mem update 결과 */
export interface UpdateJiraMemResult {
  /** 수정 성공 여부 */
  success: boolean;
  /** 수정된 메모리 id */
  id: string;
  /** 수정된 필드 목록 (jira-mem-api 가 돌려준 경우) */
  updatedFields?: string[];
}

/**
 * jira-mem-api 에서 기존 메모리를 수정한다 (jira store write 경로).
 *
 * ⚠️ saveJiraMem 과 동일하게 graceful degrade 금지 — 비200/타임아웃/not-found/파싱불가 시 throw.
 *    수정 실패를 조용히 삼키면 사용자가 변경이 반영됐다고 오인한다(데이터 정합성 훼손).
 *
 * @param id 수정할 메모리 UUID
 * @param fields 수정할 필드(undefined 제외). 최소 1개 필드는 호출자가 보장한다.
 * @returns success + id + updatedFields
 * @throws jira-mem 비활성, 비200, not-found, 타임아웃, id 추출 실패 시
 */
export async function updateJiraMem(
  id: string,
  fields: UpdateJiraMemFields,
): Promise<UpdateJiraMemResult> {
  if (!isJiraMemEnabled()) {
    throw new Error("jira-mem federated 가 비활성 상태입니다 (JIRA_MEM_ENABLED/API_KEY 확인).");
  }

  // undefined 필드는 body 에서 제외한다 — jira-mem 측 기본값/스키마와 충돌 방지.
  const body: Record<string, unknown> = { id, store: "general" };
  if (fields.content !== undefined) body.content = fields.content;
  if (fields.title !== undefined) body.title = fields.title;
  if (fields.tags !== undefined) body.tags = fields.tags;
  if (fields.category !== undefined) body.category = fields.category;
  if (fields.priority !== undefined) body.priority = fields.priority;
  if (fields.source !== undefined) body.source = fields.source;
  if (fields.status !== undefined) body.status = fields.status;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_SAVE_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_update`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`jira-mem 수정 비200 응답: ${res.status} ${detail}`.trim());
    }

    const parsed = (await res.json()) as unknown;
    const inner = extractEnvelopeObject(parsed);
    if (isJiraMemNotFound(parsed, inner)) {
      throw new Error(`jira-mem 수정 대상을 찾을 수 없습니다 (ID: ${id}).`);
    }
    if (!inner) {
      throw new Error("jira-mem 수정 응답을 파싱하지 못했습니다.");
    }
    const updatedFields = Array.isArray(inner.updatedFields)
      ? (inner.updatedFields as string[])
      : undefined;
    return { success: inner.success !== false, id, updatedFields };
  } catch (err) {
    logError(`jira-mem 수정 실패: ${err}`);
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** jira-mem delete(soft) 결과 */
export interface DeleteJiraMemResult {
  /** 삭제 성공 여부 (false 면 not-found) */
  success: boolean;
  /** 삭제 대상 id */
  id: string;
}

/**
 * jira-mem-api 에서 메모리를 soft-delete 한다 (deletedAt 마킹, jira store delete 경로).
 *
 * ⚠️ graceful degrade 금지 — 비200/타임아웃/파싱불가 시 throw.
 *    단, jira-mem-api 가 not-found 를 isError envelope 로 돌려주면 success:false 로 정상 반환한다
 *    (호출자가 "찾을 수 없음" 메시지로 처리하도록).
 *
 * @param id 삭제할 메모리 UUID
 * @returns success(찾아서 삭제했으면 true, not-found 면 false) + id
 * @throws jira-mem 비활성, 비200, 타임아웃, 파싱 불가 시
 */
export async function deleteJiraMem(id: string): Promise<DeleteJiraMemResult> {
  if (!isJiraMemEnabled()) {
    throw new Error("jira-mem federated 가 비활성 상태입니다 (JIRA_MEM_ENABLED/API_KEY 확인).");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_SAVE_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_delete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id, store: "general" }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`jira-mem 삭제 비200 응답: ${res.status} ${detail}`.trim());
    }

    const body = (await res.json()) as unknown;
    const inner = extractEnvelopeObject(body);
    if (isJiraMemNotFound(body, inner)) {
      return { success: false, id };
    }
    if (!inner) {
      throw new Error("jira-mem 삭제 응답을 파싱하지 못했습니다.");
    }
    return { success: inner.success !== false, id };
  } catch (err) {
    logError(`jira-mem 삭제 실패: ${err}`);
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}

/** jira-mem hard-purge 결과 */
export interface HardPurgeJiraMemResult {
  /** 영구 제거 성공 여부 */
  success: boolean;
  /** 제거 대상 id */
  id: string;
  /** jira-mem-api 가 돌려준 백엔드별 제거 결과 (있을 때) */
  deletedFrom?: Record<string, unknown>;
  /** 단계별 실패 집계 (있을 때) */
  errors?: string[];
  /** 오류 응답(isError envelope)의 error 문구 (있을 때 — 신규 jira-mem 의 not-found 등) */
  error?: string;
}

/**
 * jira-mem-api 에서 메모리를 영구 제거한다 (hard-purge, 비가역).
 *
 * confirm 은 정확히 "PURGE" 여야 한다(jira-mem-api 가 z.literal("PURGE") 로 검증).
 * 호출자(memoryHardPurge)가 이미 zod 단계에서 confirm 을 강제하지만,
 * 잘못된 confirm 이 들어오면 여기서도 즉시 throw 하여 비가역 작업의 오발을 막는다.
 *
 * ⚠️ graceful degrade 금지 — 비200/타임아웃/파싱불가 시 throw.
 *
 * @param id 제거할 메모리 UUID
 * @param confirm 파기 확인 문자열 (정확히 "PURGE")
 * @returns success + id + deletedFrom + errors
 * @throws jira-mem 비활성, confirm 불일치, 비200, 타임아웃, 파싱 불가 시
 */
export async function hardPurgeJiraMem(
  id: string,
  confirm: string,
): Promise<HardPurgeJiraMemResult> {
  if (!isJiraMemEnabled()) {
    throw new Error("jira-mem federated 가 비활성 상태입니다 (JIRA_MEM_ENABLED/API_KEY 확인).");
  }
  if (confirm !== "PURGE") {
    throw new Error('jira-mem hard-purge 에는 confirm:"PURGE" 가 필요합니다.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), JIRA_MEM_SAVE_TIMEOUT_MS);

  try {
    const res = await fetch(`${config.jiraMem.url}/tools/memory_hard_purge`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.jiraMem.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ id, store: "general", confirm: "PURGE" }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`jira-mem 영구제거 비200 응답: ${res.status} ${detail}`.trim());
    }

    const body = (await res.json()) as unknown;
    const inner = extractEnvelopeObject(body);
    if (!inner) {
      throw new Error("jira-mem 영구제거 응답을 파싱하지 못했습니다.");
    }
    return {
      success: inner.success === true,
      id,
      deletedFrom: (inner.deletedFrom as Record<string, unknown> | undefined) ?? undefined,
      errors: Array.isArray(inner.errors) ? (inner.errors as string[]) : undefined,
      error: typeof inner.error === "string" ? inner.error : undefined,
    };
  } catch (err) {
    logError(`jira-mem 영구제거 실패: ${err}`);
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(timer);
  }
}
