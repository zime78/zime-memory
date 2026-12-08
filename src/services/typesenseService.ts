/**
 * Typesense 전문 검색 서비스 (옵션)
 * 키워드 기반 전문 검색을 제공하여 Qdrant 벡터 검색과 하이브리드 검색을 구성한다.
 * TYPESENSE_API_KEY 미설정 시 모든 함수가 안전하게 no-op 동작한다.
 */

import Typesense from "typesense";
import type { CollectionCreateSchema } from "typesense/lib/Typesense/Collections.js";
// SearchParams 타입은 제네릭이므로 직접 사용하지 않는다
import { config } from "../config.js";
import { info, error as logError } from "../utils/logger.js";

/** Typesense 클라이언트 싱글턴 */
let client: Typesense.Client | null = null;

/** 초기화 완료 여부 */
let initialized = false;

/** Typesense 활성화 여부 확인 */
export function isTypesenseEnabled(): boolean {
  return config.typesense.enabled;
}

/** memories 컬렉션 이름 반환 */
function memoriesCollection(): string {
  const prefix = config.typesense.collectionPrefix;
  return prefix ? `${prefix}_memories` : "memories";
}

/** Typesense 클라이언트를 반환한다 (비활성 시 null) */
function getClient(): Typesense.Client | null {
  if (!isTypesenseEnabled()) return null;

  if (!client) {
    const url = new URL(config.typesense.url);
    client = new Typesense.Client({
      nodes: [
        {
          host: url.hostname,
          port: parseInt(url.port) || 8108,
          protocol: url.protocol.replace(":", ""),
        },
      ],
      apiKey: config.typesense.apiKey,
      connectionTimeoutSeconds: 5,
      retryIntervalSeconds: 0.5,
      numRetries: 2,
    });
  }
  return client;
}

/** memories 컬렉션 스키마 */
const memoriesSchema: CollectionCreateSchema = {
  name: "", // initTypesense에서 설정
  fields: [
    { name: "memory_id", type: "string" },
    { name: "title", type: "string" },
    { name: "content", type: "string" },
    { name: "category", type: "string", facet: true },
    { name: "tags", type: "string[]", facet: true },
    { name: "priority", type: "string", facet: true },
    { name: "pinned", type: "bool", facet: true },
    { name: "store", type: "string", facet: true, optional: true },
    { name: "created_at", type: "int64", sort: true },
    { name: "updated_at", type: "int64", sort: true },
  ],
  default_sorting_field: "updated_at",
};

/** Typesense 초기화 — 컬렉션이 없으면 자동 생성한다 */
export async function initTypesense(): Promise<void> {
  if (!isTypesenseEnabled() || initialized) return;

  const c = getClient();
  if (!c) return;

  const collName = memoriesCollection();
  try {
    await c.collections(collName).retrieve();
    info(`Typesense 컬렉션 확인: ${collName}`);
  } catch {
    // 컬렉션이 없으면 생성
    try {
      await c.collections().create({ ...memoriesSchema, name: collName });
      info(`Typesense 컬렉션 생성: ${collName}`);
    } catch (err) {
      logError(`Typesense 컬렉션 생성 실패: ${err}`);
      return;
    }
  }
  initialized = true;
  info("Typesense 초기화 완료");
}

/** ISO 8601 날짜 문자열을 Unix 타임스탬프(초)로 변환한다 */
function toTimestamp(isoDate?: string): number {
  if (!isoDate) return Math.floor(Date.now() / 1000);
  try {
    return Math.floor(new Date(isoDate).getTime() / 1000);
  } catch {
    return Math.floor(Date.now() / 1000);
  }
}

/** 메모리 페이로드를 Typesense 문서 형식으로 변환한다 */
export function toTypesenseDoc(
  id: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id,
    memory_id: id,
    title: (payload.title as string) || "(제목 없음)",
    content: ((payload.content as string) || "").slice(0, 10000),
    category: (payload.category as string) || "note",
    tags: (payload.tags as string[]) || [],
    priority: (payload.priority as string) || "medium",
    pinned: (payload.pinned as boolean) || false,
    store: (payload.store as string) || "general",
    created_at: toTimestamp(payload.createdAt as string),
    updated_at: toTimestamp(payload.updatedAt as string),
  };
}

/** Typesense에 문서를 저장/수정한다 (upsert) */
export async function upsertDocument(
  id: string,
  payload: Record<string, unknown>,
): Promise<boolean> {
  const c = getClient();
  if (!c) return false;

  try {
    await initTypesense();
    const doc = toTypesenseDoc(id, payload);
    await c
      .collections(memoriesCollection())
      .documents()
      .upsert(doc);
    return true;
  } catch (err) {
    logError(`Typesense upsert 실패 [${id}]: ${err}`);
    return false;
  }
}

/** Typesense에서 문서를 삭제한다 */
export async function deleteDocument(id: string): Promise<boolean> {
  const c = getClient();
  if (!c) return false;

  try {
    await c.collections(memoriesCollection()).documents(id).delete();
    return true;
  } catch (err) {
    // 문서가 없는 경우 무시
    const msg = String(err);
    if (msg.includes("not found") || msg.includes("404")) return true;
    logError(`Typesense delete 실패 [${id}]: ${err}`);
    return false;
  }
}

/** Typesense 키워드 검색 결과 타입 */
export interface TypesenseSearchResult {
  id: string;
  score: number;
  title: string;
  content: string;
  category: string;
  tags: string[];
  priority: string;
  pinned: boolean;
  store: string;
}

/** Typesense 키워드 검색을 실행한다 */
export async function searchDocuments(
  query: string,
  limit: number,
  filterOptions?: {
    category?: string;
    tags?: string[];
    priority?: string;
    status?: string;
    store?: string;
    pinned?: boolean;
  },
): Promise<TypesenseSearchResult[]> {
  const c = getClient();
  if (!c) return [];

  try {
    await initTypesense();

    // 필터 조건 구성
    const filterParts: string[] = [];
    if (filterOptions?.category) {
      filterParts.push(`category:=${filterOptions.category}`);
    }
    if (filterOptions?.tags && filterOptions.tags.length > 0) {
      filterParts.push(`tags:[${filterOptions.tags.join(",")}]`);
    }
    if (filterOptions?.priority) {
      filterParts.push(`priority:=${filterOptions.priority}`);
    }
    if (filterOptions?.store) {
      filterParts.push(`store:=${filterOptions.store}`);
    }
    if (filterOptions?.pinned !== undefined) {
      filterParts.push(`pinned:=${filterOptions.pinned}`);
    }

    const searchParams = {
      q: query,
      query_by: "title,content,tags",
      per_page: limit,
      ...(filterParts.length > 0 && { filter_by: filterParts.join(" && ") }),
    };

    const result = await c
      .collections(memoriesCollection())
      .documents()
      .search(searchParams);

    return (result.hits || []).map((hit) => {
      const doc = hit.document as Record<string, unknown>;
      // Typesense text_match_info 기반 점수를 0~1로 정규화
      const rawScore = (hit.text_match_info as Record<string, unknown>)?.score as number || 0;
      const normalizedScore = Math.min(rawScore / 1e18, 1);

      return {
        id: (doc.memory_id as string) || (doc.id as string),
        score: normalizedScore,
        title: doc.title as string,
        content: doc.content as string,
        category: doc.category as string,
        tags: doc.tags as string[],
        priority: doc.priority as string,
        pinned: doc.pinned as boolean,
        store: (doc.store as string) || "general",
      };
    });
  } catch (err) {
    logError(`Typesense search 실패: ${err}`);
    throw err;
  }
}

/** Typesense 벌크 임포트 (재인덱싱용) */
export async function bulkImport(
  documents: Array<Record<string, unknown>>,
): Promise<{ success: number; failed: number }> {
  const c = getClient();
  if (!c) return { success: 0, failed: 0 };

  try {
    await initTypesense();
    const collName = memoriesCollection();

    // 기존 컬렉션 삭제 후 재생성
    try {
      await c.collections(collName).delete();
    } catch { /* 없으면 무시 */ }
    await c.collections().create({ ...memoriesSchema, name: collName });

    // 배치 임포트
    const result = await c
      .collections(collName)
      .documents()
      .import(documents, { action: "create" });

    let success = 0;
    let failed = 0;
    for (const r of result) {
      if (r.success) success++;
      else failed++;
    }

    info(`Typesense 벌크 임포트: ${success}건 성공, ${failed}건 실패`);
    return { success, failed };
  } catch (err) {
    logError(`Typesense 벌크 임포트 실패: ${err}`);
    return { success: 0, failed: documents.length };
  }
}

/** Typesense 컬렉션 통계 조회 */
export async function getTypesenseStats(): Promise<{
  enabled: boolean;
  collection: string;
  documentCount: number;
} | null> {
  if (!isTypesenseEnabled()) return null;

  const c = getClient();
  if (!c) return null;

  try {
    const coll = await c.collections(memoriesCollection()).retrieve();
    return {
      enabled: true,
      collection: memoriesCollection(),
      documentCount: coll.num_documents || 0,
    };
  } catch {
    return { enabled: true, collection: memoriesCollection(), documentCount: 0 };
  }
}
