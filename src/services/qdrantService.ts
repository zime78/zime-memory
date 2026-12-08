/**
 * Qdrant 벡터 데이터베이스 서비스
 * 컬렉션 관리, 메모리 저장/검색/삭제 등 Qdrant 조작을 담당한다.
 */

import { QdrantClient, type Schemas } from "@qdrant/js-client-rest";
import { config } from "../config.js";
import {
  buildEmbeddingMetadata,
  getEmbeddingDescriptor,
  getEmbeddingDimensions,
} from "./embeddingService.js";
import { info, error as logError } from "../utils/logger.js";
import { deleteStoreObjects } from "./minioService.js";
import type { MemoryPayload } from "../types/index.js";

/** Qdrant 클라이언트 싱글턴 인스턴스 (lazy — 첫 사용 시 생성) */
let clientInstance: QdrantClient | null = null;

/**
 * Qdrant 클라이언트를 첫 사용 시점에 생성하여 재사용한다 (P3-1).
 * - 모듈 top-level eager 생성 시 registry의 tool eager import만으로 클라이언트가 만들어져
 *   원격(remote) 위임 경로에서도 로컬 6333 접속을 시도하는 부작용이 있었다.
 * - checkCompatibility:false — 생성 직후 서버 버전 확인 호출을 생략하여
 *   "Failed to obtain server version" stderr 노이즈를 제거한다.
 */
function getClient(): QdrantClient {
  if (!clientInstance) {
    clientInstance = new QdrantClient({
      url: config.qdrant.url,
      apiKey: config.qdrant.apiKey,
      checkCompatibility: false,
      /* 무응답 Qdrant(호스트 메모리 압박 시 Docker 연결 지연)에서 client 호출이
       * 무한 hang 하는 것을 방지. deleteExpiredDrafts/getCollectionInfo 등 전 호출에 상한. */
      timeout: config.qdrant.timeoutMs,
    });
  }
  return clientInstance;
}

/**
 * 카테고리/태그/우선순위/상태/날짜 범위/고정 필터 옵션 타입
 */
export interface FilterOptions {
  category?: string;
  tags?: string[];
  priority?: string;
  /** 메모리 상태 필터 (published 또는 draft) */
  status?: string;
  /** 생성일 시작 범위 (ISO 8601) */
  fromDate?: string;
  /** 생성일 종료 범위 (ISO 8601) */
  toDate?: string;
  /** 고정 메모리 필터 (true: 고정된 메모리만, false: 고정되지 않은 메모리만) */
  pinned?: boolean;
  /** 저장소 타입 필터 (general, images, files) */
  store?: string;
  /**
   * 소스 타입 필터 (예: "import").
   * 2026-08-07 wiki 기능 제거 이전에 적재된 legacy 행은 `"wiki"` 값을 가질 수 있다.
   */
  sourceType?: string;
}

/**
 * Qdrant SDK의 filter 파라미터 타입.
 * @qdrant/js-client-rest의 filter 타입이 내부적으로 복잡한 제네릭 구조여서
 * 직접 참조가 어렵다. 최상위 buildFilter에서만 한 번 캐스팅하고
 * 호출부에서는 이 타입을 그대로 사용하여 중복 as any를 제거한다.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type QdrantFilter = any;

/**
 * FilterOptions에서 Qdrant 필터 객체를 생성한다.
 * 각 조건은 must 배열에 추가되어 AND 조건으로 결합된다.
 * - includeDeleted: soft-delete 항목 포함 여부 (기본 false = 제외)
 * - onlyDeleted: soft-delete 항목만 조회 (휴지통 목록용 서버사이드 필터 — P2-13)
 */
export function buildFilter(
  options: FilterOptions & { includeDeleted?: boolean; onlyDeleted?: boolean } = {}
): QdrantFilter {
  const must: object[] = [];
  const must_not: object[] = [];

  if (options.onlyDeleted) {
    /* 휴지통 전용: deletedAt 필드가 존재하는 포인트만 (is_empty 부정 = 필드 존재) */
    must_not.push({ is_empty: { key: "deletedAt" } });
  } else if (!options.includeDeleted) {
    /* soft-delete된 항목 기본 제외 */
    must_not.push({ key: "deletedAt", range: { gte: "1970-01-01T00:00:00Z" } });
  }

  if (options.category) {
    must.push({
      key: "category",
      match: { value: options.category },
    });
  }

  if (options.tags && options.tags.length > 0) {
    must.push({
      key: "tags",
      match: { any: options.tags },
    });
  }

  if (options.priority) {
    must.push({
      key: "priority",
      match: { value: options.priority },
    });
  }

  if (options.status) {
    must.push({
      key: "status",
      match: { value: options.status },
    });
  }

  if (options.fromDate) {
    must.push({
      key: "createdAt",
      range: { gte: options.fromDate },
    });
  }

  if (options.toDate) {
    must.push({
      key: "createdAt",
      range: { lte: options.toDate },
    });
  }

  if (options.pinned !== undefined) {
    must.push({
      key: "pinned",
      match: { value: options.pinned },
    });
  }

  if (options.store) {
    must.push({
      key: "store",
      match: { value: options.store },
    });
  }

  if (options.sourceType) {
    must.push({
      key: "sourceType",
      match: { value: options.sourceType },
    });
  }

  if (must.length === 0 && must_not.length === 0) {
    return undefined;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const filter: Record<string, object[]> = {};
  if (must.length > 0) filter.must = must;
  if (must_not.length > 0) filter.must_not = must_not;
  // buildFilter 반환 타입이 QdrantFilter(any)이므로 호출부에서 추가 캐스팅 불필요
  return filter;
}

/**
 * 현재 임베딩 descriptor와 일치하는 벡터만 검색하도록 필터를 강화한다.
 * 모델 전환/재색인 도중 서로 다른 벡터 공간이 섞이는 것을 fail-closed로 막는다.
 * query prefix는 저장 벡터 자체를 바꾸지 않으므로 진단 메타데이터로만 기록하고
 * 검색 호환성 조건에는 document prefix만 포함한다.
 */
export function buildEmbeddingSearchFilter(
  options?: FilterOptions,
): QdrantFilter {
  const base = buildFilter(options);
  const descriptor = getEmbeddingDescriptor();
  const compatibilityConditions = [
    { key: "embed_provider", match: { value: descriptor.embed_provider } },
    { key: "embed_model", match: { value: descriptor.embed_model } },
    { key: "embed_dim", match: { value: descriptor.embed_dim } },
    {
      key: "embed_schema_version",
      match: { value: descriptor.embed_schema_version },
    },
    { key: "embed_status", match: { value: "synced" } },
    {
      key: "embed_document_prefix_hash",
      match: { value: descriptor.embed_document_prefix_hash },
    },
    {
      key: "embed_normalization",
      match: { value: descriptor.embed_normalization },
    },
  ];

  return {
    ...(base ?? {}),
    must: [...(base?.must ?? []), ...compatibilityConditions],
  };
}

/**
 * "memories" 컬렉션이 없으면 생성하고, 페이로드 인덱스를 설정한다.
 * 벡터 차원은 768, 거리 함수는 Cosine을 사용한다.
 */
export async function ensureCollection(): Promise<void> {
  const name = config.qdrant.collectionName;

  try {
    const collections = await getClient().getCollections();
    const exists = collections.collections.some((c) => c.name === name);

    if (!exists) {
      info(`컬렉션 "${name}" 생성 중...`);
      await getClient().createCollection(name, {
        vectors: {
          size: getEmbeddingDimensions(),
          distance: "Cosine",
        },
      });

      // 페이로드 필드에 키워드 인덱스 생성
      await getClient().createPayloadIndex(name, {
        field_name: "category",
        field_schema: "keyword",
      });
      await getClient().createPayloadIndex(name, {
        field_name: "priority",
        field_schema: "keyword",
      });
      await getClient().createPayloadIndex(name, {
        field_name: "tags",
        field_schema: "keyword",
      });
      await getClient().createPayloadIndex(name, {
        field_name: "status",
        field_schema: "keyword",
      });
      await getClient().createPayloadIndex(name, {
        field_name: "expiresAt",
        field_schema: "keyword",
      });
      // Phase 3 호환: pinned 필드 인덱스
      await getClient().createPayloadIndex(name, {
        field_name: "pinned",
        field_schema: "keyword",
      });
      // Phase 4 호환: parentId 필드 인덱스
      await getClient().createPayloadIndex(name, {
        field_name: "parentId",
        field_schema: "keyword",
      });
      // Multi-store: store 필드 인덱스 (general/images/files 라우팅)
      await getClient().createPayloadIndex(name, {
        field_name: "store",
        field_schema: "keyword",
      });
      // Soft-delete: deletedAt 필드 인덱스
      await getClient().createPayloadIndex(name, {
        field_name: "deletedAt",
        field_schema: "keyword",
      });

      info(`컬렉션 "${name}" 생성 완료`);
    } else {
      // 기존 컬렉션의 벡터 차원이 현재 모델 차원과 다른지 확인한다
      const collectionInfo = await getClient().getCollection(name);
      const vectorsParam = collectionInfo.config?.params?.vectors;
      const existingSize =
        vectorsParam !== null &&
        typeof vectorsParam === "object" &&
        !Array.isArray(vectorsParam)
          ? (vectorsParam as { size?: number }).size
          : undefined;

      if (existingSize !== undefined && existingSize !== getEmbeddingDimensions()) {
        info(
          `경고: 컬렉션 벡터 차원(${existingSize})과 현재 모델 차원(${getEmbeddingDimensions()})이 다릅니다. memory_reindex를 실행하세요.`
        );
      } else {
        info(`컬렉션 "${name}" 이미 존재함`);
        // 기존 컬렉션에 store 인덱스가 없을 수 있으므로 추가 시도
        try {
          await getClient().createPayloadIndex(name, {
            field_name: "store",
            field_schema: "keyword",
          });
          info(`컬렉션 "${name}"에 store 인덱스 추가됨`);
        } catch {
          // 이미 인덱스가 존재하면 무시
        }
      }
    }
  } catch (err) {
    logError("컬렉션 초기화 실패:", err);
    throw err;
  }
}

/**
 * 컬렉션의 현재 벡터 차원 수를 반환한다.
 * 프로바이더 전환 시 차원 불일치 감지에 사용한다.
 *
 * @returns 벡터 차원 수 (확인 불가 시 undefined)
 */
export async function getCollectionDimensions(): Promise<number | undefined> {
  const collectionInfo = await getClient().getCollection(config.qdrant.collectionName);
  const vectorsParam = collectionInfo.config?.params?.vectors;
  if (
    vectorsParam !== null &&
    typeof vectorsParam === "object" &&
    !Array.isArray(vectorsParam)
  ) {
    return (vectorsParam as { size?: number }).size;
  }
  return undefined;
}

/**
 * 컬렉션을 삭제하고 새 차원으로 재생성한다.
 * 프로바이더 전환 시 벡터 차원이 변경될 때 사용한다.
 * 주의: 기존 데이터가 모두 삭제되므로 재인덱싱과 함께 사용해야 한다.
 *
 * @param newDimensions - 새 벡터 차원 수
 */
export async function recreateCollection(newDimensions: number): Promise<void> {
  const name = config.qdrant.collectionName;

  // 기존 데이터를 메모리에 백업 (페이로드만)
  const allPayloads: Array<{ id: string; payload: Record<string, unknown> }> = [];
  let offset: string | undefined = undefined;
  while (true) {
    const batch = await getClient().scroll(name, {
      limit: 100,
      offset: offset ? offset : undefined,
      with_payload: true,
    });
    for (const point of batch.points) {
      allPayloads.push({
        id: String(point.id),
        payload: point.payload as Record<string, unknown>,
      });
    }
    if (!batch.next_page_offset) break;
    offset = String(batch.next_page_offset);
  }

  info(`[RECREATE] ${allPayloads.length}건의 페이로드를 백업 완료`);

  // 컬렉션 삭제 후 새 차원으로 재생성
  await getClient().deleteCollection(name);
  await getClient().createCollection(name, {
    vectors: { size: newDimensions, distance: "Cosine" },
  });

  // 페이로드 인덱스 재생성
  const indexFields = [
    "category", "priority", "tags", "status", "expiresAt",
    "pinned", "parentId", "store", "deletedAt",
  ];
  for (const field of indexFields) {
    await getClient().createPayloadIndex(name, {
      field_name: field,
      field_schema: "keyword",
    });
  }

  // 백업한 페이로드를 제로 벡터로 임시 저장 (재인덱싱에서 실제 벡터 생성)
  const zeroVector = new Array(newDimensions).fill(0);
  for (let i = 0; i < allPayloads.length; i += 100) {
    const batch = allPayloads.slice(i, i + 100);
    await getClient().upsert(name, {
      wait: true,
      points: batch.map((p) => ({
        id: p.id,
        vector: zeroVector,
        payload: p.payload,
      })),
    });
  }

  info(`[RECREATE] 컬렉션 재생성 완료 (${newDimensions}차원, ${allPayloads.length}건 페이로드 복원)`);
}

/**
 * 메모리를 Qdrant에 저장(upsert)한다.
 *
 * @param id - 메모리 고유 ID (UUID)
 * @param vector - 임베딩 벡터
 * @param payload - 메모리 페이로드 데이터
 */
export async function upsertMemory(
  id: string,
  vector: number[],
  payload: MemoryPayload
): Promise<void> {
  // 방어: upsert는 전체 교체이므로 필수 필드 기본값 보장
  if (!payload.store) {
    payload.store = "general";
  }
  if (!payload.status) {
    payload.status = "published";
  }
  await getClient().upsert(config.qdrant.collectionName, {
    wait: true,
    points: [
      {
        id,
        vector,
        payload: payload as unknown as Record<string, unknown>,
      },
    ],
  });
}

/**
 * 벡터 유사도 기반으로 메모리를 검색한다.
 *
 * @param vector - 검색 쿼리의 임베딩 벡터
 * @param limit - 반환할 최대 결과 수
 * @param filterOptions - 카테고리/태그/우선순위 필터 (선택)
 * @param scoreThreshold - 최소 유사도 점수 (선택)
 * @returns 검색 결과 배열 (점수, 페이로드 포함)
 */
export async function searchMemories(
  vector: number[],
  limit: number,
  filterOptions?: FilterOptions,
  scoreThreshold?: number
): Promise<
  Array<{
    id: string | number;
    score: number;
    payload: Record<string, unknown> | null | undefined;
  }>
> {
  // off 모드: 벡터 유사도 검색 대신 scroll+filter 기반 키워드 검색
  if (config.embedding.provider === "off") {
    const filter = filterOptions ? buildFilter(filterOptions) : undefined;
    const scrollResult = await getClient().scroll(config.qdrant.collectionName, {
      filter,
      limit,
      with_payload: true,
    });
    return scrollResult.points.map((p) => ({
      id: p.id,
      score: 0,
      payload: p.payload,
    }));
  }

  const filter = buildEmbeddingSearchFilter(filterOptions);

  const results = await getClient().search(config.qdrant.collectionName, {
    vector,
    limit,
    filter: filter,
    score_threshold: scoreThreshold,
    with_payload: true,
  });

  return results.map((r) => ({
    id: r.id,
    score: r.score,
    payload: r.payload,
  }));
}

/**
 * 필터 조건으로 메모리 목록을 스크롤(페이지네이션)한다.
 * 벡터 검색 없이 페이로드 필터만으로 조회할 때 사용한다.
 *
 * @param filterOptions - 카테고리/태그/우선순위 필터 (선택, includeDeleted/onlyDeleted 확장 옵션 허용)
 * @param limit - 반환할 최대 결과 수
 * @param offset - 스크롤 커서 (이전 응답의 next_page_offset, 첫 페이지는 undefined)
 * @returns 포인트 목록과 다음 페이지 오프셋
 */
export async function scrollMemories(
  filterOptions?: FilterOptions & { includeDeleted?: boolean; onlyDeleted?: boolean },
  limit: number = 20,
  offset?: string | number
): Promise<{
  points: Array<{
    id: string | number;
    payload: Record<string, unknown> | null | undefined;
  }>;
  nextOffset: string | number | null | undefined;
}> {
  const filter = filterOptions ? buildFilter(filterOptions) : undefined;

  const result = await getClient().scroll(config.qdrant.collectionName, {
    filter: filter,
    limit,
    /* 숫자 0 오프셋도 유효하므로 falsy(||) 대신 nullish(??) 처리 */
    offset: offset ?? undefined,
    with_payload: true,
  });

  // next_page_offset이 Record 타입일 수 있으므로 string/number만 추출한다
  const rawOffset = result.next_page_offset;
  const nextOffset =
    typeof rawOffset === "string" || typeof rawOffset === "number"
      ? rawOffset
      : rawOffset != null
        ? String(rawOffset)
        : null;

  return {
    points: result.points.map((p) => ({
      id: p.id,
      payload: p.payload,
    })),
    nextOffset,
  };
}

export async function setMemoryPayload(id: string, payload: Record<string, unknown>): Promise<void> {
  await getClient().setPayload(config.qdrant.collectionName, { wait: true, payload, points: [id] });
}

const embeddingVersionKeys = ["title", "content", "embed_revision"] as const;

function embeddingTextCondition(id: string, source: Record<string, unknown>): Schemas["Condition"][] {
  return [
    { has_id: [id] },
    ...embeddingVersionKeys.map((key) => {
      const value = source[key];
      return typeof value === "string" ? { key, match: { value } } : { is_empty: { key } };
    }),
  ];
}

/** 인라인 수정의 이전 스냅샷과 일치하는 포인트만 벡터와 함께 바꾼다. */
export async function replaceMemoryIfUnchanged(
  id: string,
  vector: number[],
  payload: MemoryPayload,
  previous: Record<string, unknown>,
): Promise<boolean> {
  const updatedAt = previous.updatedAt;
  const result = await getClient().upsert(config.qdrant.collectionName, {
    wait: true,
    points: [{ id, vector, payload: { ...payload } }],
    update_mode: "update_only",
    update_filter: {
      must: [
        ...embeddingTextCondition(id, previous),
        typeof updatedAt === "string" ? { key: "updatedAt", match: { value: updatedAt } } : { is_empty: { key: "updatedAt" } },
        { is_empty: { key: "deletedAt" } },
      ],
    },
  });
  if (result.status !== "completed") throw new Error(`메모리 수정이 완료되지 않았습니다 (ID: ${id}).`);
  const stored = (await getMemoryById(id, false, true))?.payload;
  return stored != null && stored.embed_revision === payload.embed_revision;
}

/** 계산 중 본문이 바뀌면 벡터와 완료 마커 모두 쓰지 않는다. */
export async function commitMemoryEmbedding(id: string, vector: number[], source: Record<string, unknown>): Promise<boolean> {
  const filter = { must: embeddingTextCondition(id, source) };
  const now = new Date().toISOString();
  const metadata = buildEmbeddingMetadata("synced", now);
  if (typeof source.embed_revision === "string") metadata.embed_revision = source.embed_revision;
  const results = await getClient().batchUpdate(config.qdrant.collectionName, {
    wait: true,
    operations: [
      { update_vectors: { points: [{ id, vector }], update_filter: filter } },
      { set_payload: { filter, payload: { ...metadata, reembedAt: now } } },
    ],
  });
  if (results.length !== 2 || results.some((result) => result.status !== "completed")) {
    throw new Error(`임베딩 기록이 완료되지 않았습니다 (ID: ${id}).`);
  }
  const current = (await getMemoryById(id, false, true))?.payload;
  return current?.reembedAt === now && current.embed_revision === metadata.embed_revision &&
    current.title === source.title && current.content === source.content;
}

export async function recordMemoryEmbeddingFailure(id: string, source: Record<string, unknown>): Promise<void> {
  await getClient().setPayload(config.qdrant.collectionName, {
    wait: true,
    filter: {
      must: [...embeddingTextCondition(id, source), { key: "embed_status", match: { value: "pending" } }],
    },
    payload: { embed_status: "failed" },
  });
}

/** 포인트를 유지하고 deletedAt을 설정한다. */
export async function deleteMemory(id: string): Promise<void> {
  const now = new Date().toISOString();
  await getClient().setPayload(config.qdrant.collectionName, {
    payload: { deletedAt: now },
    points: [id],
  });
}

/**
 * soft-delete된 메모리를 복원한다.
 * deletedAt 페이로드 키를 제거한다.
 */
export async function restoreMemory(id: string): Promise<void> {
  await getClient().deletePayload(config.qdrant.collectionName, {
    keys: ["deletedAt"],
    points: [id],
  });
}

/**
 * ID로 메모리를 영구 삭제한다 (hard delete).
 * soft-delete 이후 보존 기간이 지난 항목에만 사용한다.
 */
export async function hardDeleteMemory(id: string): Promise<void> {
  await getClient().delete(config.qdrant.collectionName, {
    wait: true,
    points: [id],
  });
}

/**
 * 메모리 payload 를 병합 갱신하고, 병합으로는 지울 수 없는 키만 제거한다 (벡터는 유지).
 * payload 전체 교체(`PUT /points/payload`)는 호출자가 읽은 뒤 끼어든 동시 쓰기 — 특히 soft-delete 의 `deletedAt` — 를
 * 지워 삭제한 메모리를 되살린다(RF8/F5). 그래서 병합(set_payload)으로 쓰고 `removeKeys` 만 delete_payload 로 지운다(C2).
 * - 지울 키가 없으면 set_payload 1회(`POST /points/payload`)다.
 * - 지울 키가 있으면 batch 1회(`POST /points/batch`)에 [delete_payload, set_payload] 순서로 담는다. batch 는 순서대로
 *   적용되지만 트랜잭션이 아니라서, 중간 실패 때 남는 상태가 "키 제거만 반영"(만료 없음 쪽)이 되도록 제거를 먼저 둔다.
 * - `deletedAt` 은 쓰지도 지우지도 않는다 — soft-delete·복원은 deleteMemory·restoreMemory 전용이라 payload 에 실려 와도
 *   set 에서 빼고, 제거 요청에 있어도 지우지 않는다. payload 에 값이 있는 키도 요청돼도 지우지 않는다.
 * - 없는 포인트(동시 hard-delete)면 Qdrant 가 404 로 거부해 다시 만들지 않는다(upsert 를 쓰지 않는 이유).
 *
 * @param id - 메모리 UUID
 * @param payload - 병합할 payload (undefined 값 키는 직렬화에서 빠진다)
 * @param removeKeys - 저장소에서 제거할 키 — 읽은 payload 에 없던 키도 된다(없는 키의 delete_payload 는 Qdrant 에서 무해)
 */
export async function mergeMemoryPayload(
  id: string,
  payload: Record<string, unknown>,
  removeKeys: readonly string[] = []
): Promise<void> {
  const setPayload = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "deletedAt"));
  const keys = removeKeys.filter((key) => key !== "deletedAt" && setPayload[key] === undefined);
  if (keys.length === 0) {
    await getClient().setPayload(config.qdrant.collectionName, { wait: true, payload: setPayload, points: [id] });
    return;
  }
  await getClient().batchUpdate(config.qdrant.collectionName, {
    wait: true,
    operations: [
      { delete_payload: { keys, points: [id] } },
      { set_payload: { payload: setPayload, points: [id] } },
    ],
  });
}

/**
 * 보존 기간이 지난 soft-delete 항목을 일괄 영구 삭제한다.
 * 보존 기간 기본값은 두지 않는다(C18 — 미설정 = 자동 purge 없음). 양의 정수가 아니면(0·음수·소수·NaN·undefined)
 * cutoff 가 현재 이후가 되거나 계산이 깨져 휴지통 전체가 지워질 수 있으므로 Qdrant 요청 전에 거부한다.
 * D2: soft-delete 는 images/files 의 MinIO 오브젝트를 남기므로, 영구 삭제한 포인트의 오브젝트도 여기서 지운다
 * (hard-purge 와 같은 순서·정책 — Qdrant 삭제 뒤 best-effort, 실패는 오류 로그로 남겨 orphan 을 추적한다).
 * @param retentionDays - 보존 기간 (일, 양의 정수)
 */
export async function purgeExpiredQdrantDeletes(retentionDays: number): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`soft-delete 보존 기간은 양의 정수(일)여야 합니다: ${String(retentionDays)}`);
  }
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  let totalPurged = 0;

  /* soft-delete된 항목 중 보존 기간 초과한 것을 반복 조회/삭제 */
  while (true) {
    // QdrantFilter(any)로 타입 지정 — Qdrant SDK filter 타입이 복잡한 제네릭 구조여서 직접 할당 불가
    const expiredFilter: QdrantFilter = {
      must: [{ key: "deletedAt", range: { lt: cutoff } }],
    };
    const result = await getClient().scroll(config.qdrant.collectionName, {
      filter: expiredFilter,
      limit: 100,
      /* D2: 함께 지울 MinIO 오브젝트 위치만 읽는다 */
      with_payload: ["store", "bucket", "objectKey"],
    });

    if (result.points.length === 0) break;

    const ids = result.points.map(p => p.id);
    await getClient().delete(config.qdrant.collectionName, {
      wait: true,
      points: ids as string[],
    });

    const objects = await deleteStoreObjects(result.points.map((p) => p.payload));
    for (const message of objects.errors) logError(`[PURGE] ${message}`);

    totalPurged += ids.length;
  }

  if (totalPurged > 0) {
    info(`만료된 soft-delete Qdrant 포인트 ${totalPurged}건 영구 삭제됨`);
  }
  return totalPurged;
}

/**
 * 컬렉션의 상태 정보(포인트 수, 인덱싱 상태 등)를 반환한다.
 */
export async function getCollectionInfo(): Promise<{
  pointsCount: number;
  status: string;
  segmentsCount: number;
}> {
  const info = await getClient().getCollection(config.qdrant.collectionName);

  return {
    pointsCount: info.points_count ?? 0,
    status: info.status,
    segmentsCount: info.segments_count ?? 0,
  };
}

/**
 * ID로 단일 메모리를 조회한다.
 * getClient().retrieve()를 사용하여 특정 포인트를 가져온다.
 *
 * @param id - 조회할 메모리의 UUID
 * @param withVector - 벡터 포함 여부 (기본값: false)
 * @returns 포인트 정보 또는 null (존재하지 않을 경우)
 */
export async function getMemoryById(
  id: string,
  withVector?: boolean,
  includeDeleted?: boolean
): Promise<{
  id: string | number;
  payload: Record<string, unknown> | null | undefined;
  vector?: number[];
} | null> {
  const results = await getClient().retrieve(config.qdrant.collectionName, {
    ids: [id],
    with_payload: true,
    with_vector: withVector ?? false,
  });

  if (results.length === 0) {
    return null;
  }

  const point = results[0];
  /* soft-delete된 포인트는 기본적으로 반환하지 않는다 */
  if (!includeDeleted && (point.payload as Record<string, unknown>)?.deletedAt) {
    return null;
  }
  return {
    id: point.id,
    payload: point.payload as Record<string, unknown> | null | undefined,
    vector: withVector ? (point.vector as number[] | undefined) : undefined,
  };
}

/**
 * 필터 조건에 해당하는 메모리 수를 반환한다.
 * getClient().count()를 사용하여 정확한 개수를 조회한다.
 *
 * @param filterOptions - 카테고리/태그/우선순위 필터 (선택)
 * @returns 매칭되는 포인트 수
 */
export async function countByFilter(
  filterOptions?: FilterOptions
): Promise<number> {
  const filter = filterOptions ? buildFilter(filterOptions) : undefined;

  const result = await getClient().count(config.qdrant.collectionName, {
    filter: filter,
    exact: true,
  });

  return result.count;
}

/**
 * 필터 조건에 해당하는 메모리를 일괄 삭제한다.
 * 포인트 ID가 아닌 필터 셀렉터를 사용하여 삭제한다.
 * 심층 방어(C1): buildFilter 는 soft-delete 제외·store 조건을 항상 넣으므로 필터 객체가 비지 않는다 —
 * 공백뿐인 태그를 뺀 뒤 store 외에 대상을 좁히는 조건이 하나도 없으면(= store 전체 삭제) 요청 전에 거부한다.
 * 남는 태그는 원문 그대로 매칭한다(저장·list·search 와 같은 규칙 — trim 하면 대상이 바뀐다, RF15/F3).
 *
 * @param filterOptions - 카테고리/태그/우선순위 필터 (store 외 비어 있지 않은 조건 최소 하나 필수)
 */
export async function deleteByFilter(
  filterOptions: FilterOptions
): Promise<void> {
  const tags = filterOptions.tags?.filter((tag) => tag.trim().length > 0);
  const filter = buildFilter({ ...filterOptions, tags });
  const narrowing = ((filter?.must ?? []) as Array<{ key?: string }>).filter((cond) => cond.key !== "store");

  if (!filter || narrowing.length === 0) {
    throw new Error("삭제 필터가 비어있습니다. store 외에 비어 있지 않은 필터 조건이 최소 하나 필요합니다 (전체 삭제 방지).");
  }

  await getClient().delete(config.qdrant.collectionName, {
    wait: true,
    filter: filter,
  });
}

/**
 * 만료된 draft 메모리를 일괄 삭제한다.
 * expiresAt이 현재 시각보다 이전인 draft 상태의 메모리를 제거한다.
 *
 * @returns 삭제 완료 여부
 */
export async function deleteExpiredDrafts(): Promise<void> {
  const now = new Date().toISOString();

  const filter = {
    must: [
      { key: "status", match: { value: "draft" } },
      { key: "expiresAt", range: { lt: now } },
    ],
  };

  await getClient().delete(config.qdrant.collectionName, {
    wait: true,
    filter: filter,
  });
}
