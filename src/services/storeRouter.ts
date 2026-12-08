/**
 * Store 라우팅 디스패처 (슬림 코디네이터)
 * store 파라미터에 따라 Qdrant, MinIO, SQLCipher로 요청을 분배한다.
 * 개별 store 연산은 stores/ 하위 파일에 위임한다.
 */

import { buildEmbeddingMetadata, generateEmbedding } from "./embeddingService.js";
import {
  searchMemories,
  deleteMemory,
  getMemoryById,
  countByFilter,
  getCollectionInfo,
  upsertMemory,
} from "./qdrantService.js";
import type { FilterOptions } from "./qdrantService.js";
import {
  getPresignedUrl,
  resolveBucket,
  getBucketUsage,
  isMinioReady,
} from "./minioService.js";
import {
  searchSecrets,
  getSecret,
  updateSecret,
  deleteSecret,
  countSecrets,
  isSqlcipherReady,
} from "./sqlcipherService.js";
import { isOnline } from "./connectionMonitor.js";
import {
  cacheMemory,
  getCachedMemory,
  cacheSearchResults,
  getCachedSearch,
  getCachedList,
} from "./cacheService.js";
import { config } from "../config.js";
import { info, error as logError } from "../utils/logger.js";
import type { MemoryPayload, MemoryStore, RouteResult } from "../types/index.js";
import { syncUpsert, syncDelete } from "./typesenseSync.js";
import { isTypesenseEnabled } from "./typesenseService.js";
import { isJiraMemEnabled, searchJiraMem } from "./jiraMemService.js";
import {
  isVaultwardenEnabled,
  syncSecret,
  deleteVaultwardenCipher,
} from "./vaultwardenSync.js";
import { assertStoreMatches } from "../utils/storeGuard.js";
import { ensureMinioReady, ensureSqlcipherReady } from "./lazyInit.js";

/** store 라우팅 결과의 공통 형태 — 하위 호환을 위해 re-export */
export type { RouteResult } from "../types/index.js";

// ─────────────────────────────────────────────
// Re-exports from store files
// ─────────────────────────────────────────────

export { saveGeneral, searchQdrant } from "./stores/generalOps.js";
export { saveFile } from "./stores/fileOps.js";
export { saveSecretEntry } from "./stores/secretOps.js";

// ─────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────

/**
 * 크로스 스토어 검색 — Qdrant + SQLCipher 병렬 (+ jira-mem federated, includeJira 가 false 가 아닐 때).
 * includeJira 를 생략하면 기존처럼 jira-mem 을 병합한다(다른 호출자 동작 불변).
 */
export async function searchAll(args: {
  query: string;
  limit: number;
  filterOptions?: FilterOptions;
  scoreThreshold?: number;
  /** false 면 jira-mem 을 호출하지 않는다 (생략·true 는 기존 동작) */
  includeJira?: boolean;
}): Promise<
  Array<{
    id: string | number;
    score: number | null;
    store: string;
    matchType: "vector" | "keyword" | "cache";
    payload?: Record<string, unknown> | null;
    presignedUrl?: string;
    _fromCache?: boolean;
  }>
> {
  /* 오프라인 + 캐시 활성 → 캐시에서 검색 */
  if (config.cache.enabled && !isOnline()) {
    const cached = getCachedSearch(args.query);
    if (cached) return cached.map((r) => ({ ...r, matchType: "cache" as const }));
    return getCachedList(args.filterOptions?.store, args.limit);
  }

  /* Qdrant(general+images+files) + SQLCipher(secrets) 병렬 실행 */
  const [qdrantResults, secretResults] = await Promise.all([
    (async () => {
      const vector = await generateEmbedding(args.query, "query");
      /* store 필터 없이 모든 Qdrant 데이터 검색 */
      const results = await searchMemories(
        vector,
        args.limit,
        args.filterOptions,
        args.scoreThreshold,
      );

      return Promise.all(
        results.map(async (r) => {
          const payload = r.payload as Record<string, unknown> | undefined;
          const store = (payload?.store as string) || "general";
          let presignedUrl: string | undefined;

          if (
            isMinioReady() &&
            (store === "images" || store === "files") &&
            payload?.objectKey &&
            payload?.bucket
          ) {
            try {
              presignedUrl = await getPresignedUrl(
                payload.bucket as string,
                payload.objectKey as string,
              );
            } catch { /* presigned URL 생성 실패는 무시 — 메타데이터만 반환 */ }
          }

          return {
            id: r.id,
            score: r.score as number | null,
            store,
            matchType: "vector" as const,
            payload: r.payload,
            presignedUrl,
          };
        }),
      );
    })(),
    (async () => {
      /* isSqlcipherReady 가드 — 미초기화 또는 쿼리 실패 시 빈 배열 반환 */
      let secrets: import("../types/index.js").SecretRow[] = [];
      if (isSqlcipherReady()) {
        try {
          secrets = searchSecrets({ query: args.query, limit: args.limit });
        } catch {
          /* SQLCipher 쿼리 실패 시 secrets 결과 없이 진행 */
        }
      }
      return secrets.map((s) => ({
        id: s.id as string | number,
        score: null,
        store: "secrets",
        matchType: "keyword" as const,
        payload: {
          name: s.name,
          secretType: s.secretType,
          service: s.service,
          tags: s.tags,
          notes: s.notes,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        } as Record<string, unknown>,
        presignedUrl: undefined,
      }));
    })(),
  ]);

  /* Typesense 키워드 검색 병렬 실행 (하이브리드) */
  let typesenseResults: Array<{
    id: string | number;
    score: number | null;
    store: string;
    matchType: "keyword";
    payload?: Record<string, unknown> | null;
  }> = [];
  if (isTypesenseEnabled()) {
    try {
      const { searchDocuments } = await import("./typesenseService.js");
      const tsResults = await searchDocuments(
        args.query,
        args.limit,
        args.filterOptions as Record<string, unknown> | undefined,
      );
      typesenseResults = tsResults.map((t) => ({
        id: t.id,
        score: t.score,
        store: t.store,
        matchType: "keyword" as const,
        payload: {
          title: t.title,
          content: t.content,
          category: t.category,
          tags: t.tags,
          priority: t.priority,
          pinned: t.pinned,
          store: t.store,
        },
      }));
    } catch { /* Typesense 실패 시 무시 */ }
  }

  /* jira-mem federated 검색 (옵션) — 실패/타임아웃 시 빈 배열로 graceful degrade */
  let jiraResults: Array<{
    id: string | number;
    score: number | null;
    store: string;
    matchType: "vector";
    payload?: Record<string, unknown> | null;
  }> = [];
  if (args.includeJira !== false && isJiraMemEnabled()) {
    try {
      jiraResults = await searchJiraMem(args.query, args.limit, args.filterOptions);
    } catch {
      /* jira-mem 실패 시 무시 — 운영 검색 보호 */
    }
  }

  /* score 기준 병합 — Qdrant + Typesense + jira-mem + Secrets, ID 중복 제거 */
  type MergedResult = {
    id: string | number;
    score: number | null;
    store: string;
    matchType: "vector" | "keyword" | "cache";
    payload?: Record<string, unknown> | null;
    presignedUrl?: string;
    _fromCache?: boolean;
  };
  /* dedup 키는 복합키(`store:id`)를 사용한다.
     - jira(store="jira")와 운영(general/images/files/secrets)은 서로 다른 도메인이므로
       id 동일성만으로 dedup 할 이유가 없다. 단일 id 키였을 때는 UUID 충돌(확률~0) 시
       jira 결과가 조용히 드롭되는 설계 취약점이 있었다. 복합키로 도메인을 분리해 제거한다.
     - 운영 내부(qdrant/typesense/secrets)는 모두 동일 store 표기(general 등)를 공유하므로
       복합키여도 기존 단일-id dedup 과 동일하게 동작한다(동등성 무회귀).
     - 현재 운영 memories 엔 jira 데이터가 없어 실동작 변화는 없다 — 미래 안전장치. */
  const mergedMap = new Map<string, MergedResult>();
  const mergeKey = (store: string, id: string | number): string => `${store}:${id}`;
  for (const r of qdrantResults) {
    mergedMap.set(mergeKey(r.store, r.id), r);
  }
  for (const t of typesenseResults) {
    const key = mergeKey(t.store, t.id);
    if (!mergedMap.has(key)) {
      mergedMap.set(key, { ...t, presignedUrl: undefined });
    }
  }
  for (const j of jiraResults) {
    /* jira score 는 jira-mem 의 raw cosine, 운영(qdrant)은 hybrid(vector0.6+keyword0.4).
       동일 bge-m3 임베딩이라 근사 비교가 가능하다는 전제로 단순 score 정렬에 섞는다.
       (C2 동등성 Jaccard@10 0.994 확인 — 급격한 정규화 변경 금지. 향후 RRF 검토.) */
    const key = mergeKey(j.store, j.id);
    if (!mergedMap.has(key)) {
      mergedMap.set(key, { ...j, presignedUrl: undefined });
    }
  }
  for (const s of secretResults) {
    mergedMap.set(mergeKey(s.store, s.id), s);
  }

  const merged = Array.from(mergedMap.values());
  merged.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

  const results = merged.slice(0, args.limit);

  /* 온라인 + 캐시 활성 → 결과를 캐시에 저장
     - secrets 제외: 암호화 없는 cache.db에 민감 메타데이터 저장 방지
     - jira 제외: jira-mem 부분/stale 결과가 오프라인 캐시로 served 되는 오염 방지 */
  if (config.cache.enabled) {
    const cacheable = results.filter((r) => r.store !== "secrets" && r.store !== "jira");
    cacheSearchResults(args.query, cacheable);
    for (const r of cacheable) {
      if (r.payload && r.id) {
        cacheMemory(String(r.id), r.store, r.payload as Record<string, unknown>);
      }
    }
  }

  return results;
}

// ─────────────────────────────────────────────
// Get
// ─────────────────────────────────────────────

/** ID로 메모리를 조회한다. images/files는 presigned URL 포함 */
export async function getByStore(
  store: MemoryStore,
  id: string,
): Promise<{
  found: boolean;
  store: MemoryStore;
  data?: Record<string, unknown>;
  presignedUrl?: string;
  _fromCache?: boolean;
}> {
  /* 오프라인 + 캐시 활성 + secrets 아닌 경우 → 캐시에서 조회 */
  if (config.cache.enabled && !isOnline() && store !== "secrets") {
    const cached = getCachedMemory(id);
    if (cached) {
      return { found: true, store: cached.store as MemoryStore, data: cached.payload, _fromCache: true };
    }
    return { found: false, store };
  }

  if (store === "secrets") {
    /* isSqlcipherReady 가드 — 미초기화 시 found: false 반환 */
    if (!isSqlcipherReady()) return { found: false, store };
    const secret = getSecret(id);
    if (!secret) return { found: false, store };
    return { found: true, store, data: secret as unknown as Record<string, unknown> };
  }

  /* general/images/files — Qdrant 조회 */
  const result = await getMemoryById(id);
  if (!result) return { found: false, store };
  assertStoreMatches(result.payload as Record<string, unknown> | null | undefined, store);

  let presignedUrl: string | undefined;
  const payload = result.payload as Record<string, unknown> | undefined;

  if (
    (store === "images" || store === "files") &&
    payload?.objectKey &&
    payload?.bucket
  ) {
    try {
      presignedUrl = await getPresignedUrl(
        payload.bucket as string,
        payload.objectKey as string,
      );
    } catch { /* presigned URL 생성 실패는 무시 — 메타데이터만 반환 */ }
  }

  /* 온라인 + 캐시 활성 → 결과를 캐시에 저장 */
  if (config.cache.enabled && result.payload) {
    cacheMemory(id, store, result.payload as Record<string, unknown>);
  }

  return {
    found: true,
    store,
    data: result.payload as Record<string, unknown>,
    presignedUrl,
  };
}

// ─────────────────────────────────────────────
// Delete
// ─────────────────────────────────────────────

/**
 * store별 삭제 (general/images/files 는 Qdrant soft-delete — deletedAt 만 설정).
 * D2: images/files 의 MinIO 객체는 지우지 않는다 — soft-delete 는 restore-item 으로 되돌릴 수 있어야 하므로
 * 객체는 영구 삭제 경로(hard-purge·보존 기간 purge·bulk-delete)에서만 지운다.
 *
 * @param store - 대상 store
 * @param id - 메모리 UUID
 * @returns 대상이 있었으면 true
 * @throws StoreMismatchError 요청 store 와 실제 store 가 다르면
 */
export async function deleteByStore(
  store: MemoryStore,
  id: string,
): Promise<boolean> {
  /* 오프라인 시 쓰기 차단 (secrets 제외 — 로컬 SQLCipher) */
  if (config.cache.enabled && !isOnline() && store !== "secrets") {
    throw new Error("오프라인 모드에서는 삭제 작업을 수행할 수 없습니다. SSH 터널 연결을 확인하세요.");
  }

  if (store === "secrets") {
    await ensureSqlcipherReady();
    // 삭제 전 이름 조회 (Vaultwarden cipher 검색용)
    const secret = getSecret(id);
    const deleted = deleteSecret(id);
    // Vaultwarden 동기화 — 삭제 (fire-and-forget)
    if (deleted && isVaultwardenEnabled() && secret) {
      deleteVaultwardenCipher(secret.name)
        .catch((err) => logError("[VAULTWARDEN] 삭제 동기화 실패:", err));
    }
    return deleted;
  }

  if (store === "general" || store === "images" || store === "files") {
    const existing = await getMemoryById(id);
    if (!existing) return false;
    assertStoreMatches(existing.payload as Record<string, unknown> | null | undefined, store);

    await deleteMemory(id);
  }

  /* Typesense 동기화 — 삭제 (fire-and-forget) */
  if (isTypesenseEnabled()) {
    syncDelete(id).catch((err) => logError(`Typesense sync delete 실패: ${err}`));
  }

  return true;
}

// ─────────────────────────────────────────────
// Update
// ─────────────────────────────────────────────

/** store별 수정. images/files는 description 변경 시 재임베딩 */
export async function updateByStore(
  store: MemoryStore,
  id: string,
  updates: Record<string, unknown>,
): Promise<boolean> {
  /* 오프라인 시 쓰기 차단 (secrets 제외 — 로컬 SQLCipher) */
  if (config.cache.enabled && !isOnline() && store !== "secrets") {
    throw new Error("오프라인 모드에서는 수정 작업을 수행할 수 없습니다. SSH 터널 연결을 확인하세요.");
  }

  if (store === "secrets") {
    await ensureSqlcipherReady();
    const result = updateSecret({
      id,
      name: updates.name as string | undefined,
      value: updates.value as string | undefined,
      secretType: updates.secretType as string | undefined,
      service: updates.service as string | undefined,
      tags: updates.tags as string[] | undefined,
      notes: updates.notes as string | undefined,
      expiresAt: updates.expiresAt as string | undefined,
    });
    // Vaultwarden 동기화 — 수정 (가용 시에만, fire-and-forget)
    if (result && isVaultwardenEnabled()) {
      const updated = getSecret(id);
      if (updated) {
        syncSecret({
          id: updated.id,
          name: updated.name,
          value: updated.value,
          secretType: updated.secretType,
          service: updated.service,
          tags: updated.tags,
          notes: updated.notes,
        }).catch((err) => logError("[VAULTWARDEN] 수정 동기화 실패:", err));
      }
    }
    return result;
  }

  /* general/images/files — Qdrant 업데이트 */
  const existing = await getMemoryById(id, true);
  if (!existing) return false;
  assertStoreMatches(existing.payload as Record<string, unknown> | null | undefined, store);

  const payload = { ...(existing.payload as Record<string, unknown>) } as unknown as MemoryPayload;
  const now = new Date().toISOString();

  /* 제공된 필드만 업데이트 */
  for (const [key, val] of Object.entries(updates)) {
    if (val !== undefined) {
      (payload as unknown as Record<string, unknown>)[key] = val;
    }
  }
  payload.updatedAt = now;

  /* description 또는 content 변경 시 재임베딩 */
  let vector = existing.vector as number[] | undefined;
  let regeneratedEmbedding = false;
  if (updates.content || updates.description || updates.title) {
    const embeddingText =
      store === "images" || store === "files"
        ? (payload.description || payload.content)
        : payload.title
          ? `${payload.title}\n\n${payload.content}`
          : payload.content;
    vector = await generateEmbedding(embeddingText, "document");
    regeneratedEmbedding = true;
  }

  if (!vector) {
    /* 벡터가 없으면 업데이트 불가 — 에러 처리 */
    throw new Error(`메모리 ${id}의 벡터를 찾을 수 없습니다. 재인덱싱이 필요할 수 있습니다.`);
  }
  if (regeneratedEmbedding) {
    Object.assign(payload, buildEmbeddingMetadata("synced"));
  }

  await upsertMemory(id, vector, payload);

  /* Typesense 동기화 — 수정 (fire-and-forget) */
  if (isTypesenseEnabled()) {
    syncUpsert(id, payload as unknown as Record<string, unknown>).catch(
      (err) => logError(`Typesense sync upsert 실패: ${err}`),
    );
  }

  return true;
}

// ─────────────────────────────────────────────
// Stats
// ─────────────────────────────────────────────

/** 전체 store 통합 통계 */
export async function getUnifiedStats(): Promise<{
  general: { pointsCount: number; status: string };
  images: { objectCount: number; totalSize: number };
  files: { objectCount: number; totalSize: number };
  secrets: { total: number; breakdown?: Record<string, number> };
  totalPoints: number;
}> {
  const qdrantInfo = await getCollectionInfo();

  /* API 재기동 직후 첫 stats 호출에서도 실제 store 수치를 반환하도록 lazy-init 한다.
   * 미설정 store는 allSettled로 격리해 기존의 부분 통계 반환 계약을 유지한다. */
  await Promise.allSettled([ensureMinioReady(), ensureSqlcipherReady()]);

  /* MinIO/SQLCipher 미초기화 시 기본값 반환 — 서버 크래시 방지 */
  const defaultUsage = { objectCount: 0, totalSize: 0 };
  const defaultSecrets = { total: 0, breakdown: {} as Record<string, number> };

  const imagesUsage = isMinioReady()
    ? await getBucketUsage(resolveBucket("images")).catch(() => defaultUsage)
    : defaultUsage;
  const filesUsage = isMinioReady()
    ? await getBucketUsage(resolveBucket("files")).catch(() => defaultUsage)
    : defaultUsage;
  let secretsCount: { total: number; breakdown?: Record<string, number> } = defaultSecrets;
  if (isSqlcipherReady()) {
    try {
      secretsCount = countSecrets("secret_type");
    } catch (err) {
      logError("SQLCipher 통계 조회 실패:", err);
    }
  }

  const generalCount = config.minio.localObjectDir
    ? await countByFilter({ store: "general" })
    : qdrantInfo.pointsCount;

  return {
    general: { pointsCount: generalCount, status: qdrantInfo.status },
    images: imagesUsage,
    files: filesUsage,
    secrets: secretsCount,
    totalPoints:
      generalCount + imagesUsage.objectCount + filesUsage.objectCount + secretsCount.total,
  };
}
