/**
 * memory_search 도구
 * 벡터 유사도 기반으로 메모리를 검색한다.
 */

import { z } from "zod";
import { generateEmbedding, isEmbeddingOff } from "../services/embeddingService.js";
import { searchMemories } from "../services/qdrantService.js";
import type { FilterOptions } from "../services/qdrantService.js";
import { searchQdrant, searchAll } from "../services/storeRouter.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { isTypesenseEnabled, searchDocuments } from "../services/typesenseService.js";
import { isJiraMemEnabled, searchJiraMem } from "../services/jiraMemService.js";

/** memory_search 도구의 입력 스키마 */
export const memorySearchSchema = z.object({
  /** 저장소 타입 (기본: general, "all"이면 크로스 검색) */
  store: z
    .enum(["general", "images", "files", "secrets", "all"])
    .default("general"),
  /** 검색 쿼리 텍스트 (필수) */
  query: z.string().min(1, "검색어는 비어있을 수 없습니다"),
  /** 반환할 최대 결과 수 (1~20, 기본값: 5) */
  limit: z.number().int().min(1).max(20).default(5),
  /** 카테고리 필터 (선택) */
  category: z
    .enum(["note", "knowledge", "reference", "snippet", "decision", "custom"])
    .optional(),
  /** 태그 필터 (선택, OR 조건, Claude Code MCP가 string으로 전달할 경우 array로 변환) */
  tags: z.preprocess(
    (val) => {
      if (val === undefined) return undefined;
      if (Array.isArray(val)) return val;
      if (typeof val === "string") {
        try { const parsed = JSON.parse(val); if (Array.isArray(parsed)) return parsed; } catch {}
        return val.split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      return undefined;
    },
    z.array(z.string()).optional()
  ),
  /** 우선순위 필터 (선택) */
  priority: z.enum(["low", "medium", "high", "critical"]).optional(),
  /** 최소 유사도 점수 (0~1, 기본값: 0.3) */
  scoreThreshold: z.number().min(0).max(1).default(0.3),
  /** 메모리 상태 필터 (선택, 명시 시 includeDrafts 무시) */
  status: z.enum(["published", "draft"]).optional(),
  /** draft 포함 여부 (기본: false, false면 자동으로 status="published" 필터 적용) */
  includeDrafts: z.boolean().default(false),
  /** 생성일 시작 범위 (ISO 8601, 선택) */
  fromDate: z.string().datetime().optional(),
  /** 생성일 종료 범위 (ISO 8601, 선택) */
  toDate: z.string().datetime().optional(),
  /**
   * 응답 축소 모드 (토큰 절약).
   * true 설정 시 결과 항목을 {id, title, score}로 축소하고 notice/searchMode 등 메타를 제외한다.
   * 기본 false — 기존 호출자 호환.
   */
  compact: z.boolean().default(false),
  /**
   * jira-mem federated 병합 여부 (기본 true — 기존 호출자 동작 유지).
   * false 면 general·all 검색에서 jira-mem 을 호출하지 않아 store:"jira" 결과가 나오지 않는다.
   * CLI 는 `--no-include-jira`(끄기)·`--include-jira`, JSON 입력은 `includeJira` 로 지정한다.
   * boolean 만 받는다 — "false" 같은 문자열은 검증 실패(원격 400 → exit 2, 로컬 exit 2).
   * D3: true 여도 tags·category·priority·fromDate·toDate·status(draft) 필터가 있으면 jira 결과가 그 필터를 지키지 못하므로
   * 병합하지 않는다(searchJiraMem → hasJiraUnsupportedFilter).
   */
  includeJira: z.boolean().default(true),
});

export type MemorySearchInput = z.infer<typeof memorySearchSchema>;

/**
 * 쿼리 텍스트를 임베딩한 뒤 Qdrant에서 유사한 메모리를 검색한다.
 * 선택적으로 카테고리, 태그, 우선순위 필터를 적용할 수 있다.
 *
 * @param args - 검색 조건
 * @returns MCP 응답 형식의 검색 결과
 */
export async function memorySearch(args: MemorySearchInput) {
  // ─── 크로스 스토어 검색 ───
  if (args.store === "all") {
    const filterOptions: FilterOptions = {};
    if (args.category) filterOptions.category = args.category;
    if (args.tags) filterOptions.tags = args.tags;
    if (args.priority) filterOptions.priority = args.priority;
    if (args.status) filterOptions.status = args.status;
    else if (!args.includeDrafts) filterOptions.status = "published";
    if (args.fromDate) filterOptions.fromDate = args.fromDate;
    if (args.toDate) filterOptions.toDate = args.toDate;

    const results = await searchAll({
      query: args.query,
      limit: args.limit,
      filterOptions,
      scoreThreshold: args.scoreThreshold,
      includeJira: args.includeJira,
    });

    if (args.compact) {
      return jsonResponse({
        resultCount: results.length,
        results: results.map((r) => ({
          id: r.id,
          title:
            ((r.payload as Record<string, unknown> | null)?.title as string) ||
            "(제목 없음)",
          score: r.score != null ? Math.round(r.score * 1000) / 1000 : null,
        })),
      } as Record<string, unknown>);
    }
    return jsonResponse({
      query: args.query,
      store: "all",
      resultCount: results.length,
      results: results.map((r) => ({
        id: r.id,
        score: r.score != null ? Math.round(r.score * 1000) / 1000 : null,
        store: r.store,
        matchType: r.matchType,
        payload: r.payload,
        presignedUrl: r.presignedUrl,
      })),
    } as Record<string, unknown>);
  }

  // ─── secrets store 검색 ───
  if (args.store === "secrets") {
    const { searchSecrets, isSqlcipherReady, initSqlcipher } = await import("../services/sqlcipherService.js");
    /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
    if (!isSqlcipherReady()) {
      try {
        await initSqlcipher();
      } catch {
        return errorResponse("SQLCipher가 초기화되지 않았습니다. ZIME_ENCRYPTION_KEY 환경변수를 확인하세요.");
      }
    }
    const results = searchSecrets({
      query: args.query,
      tags: args.tags,
      limit: args.limit,
    });

    if (args.compact) {
      return jsonResponse({
        resultCount: results.length,
        results: results.map((s) => ({
          id: s.id,
          title: s.name,
          score: null,
        })),
      } as Record<string, unknown>);
    }
    return jsonResponse({
      query: args.query,
      store: "secrets",
      resultCount: results.length,
      results: results.map((s) => ({
        id: s.id,
        name: s.name,
        secretType: s.secretType,
        service: s.service,
        tags: s.tags,
        notes: s.notes,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      })),
    } as Record<string, unknown>);
  }

  // ─── general/images/files store 검색 (Qdrant + Typesense 하이브리드) ───
  const filterOptions: FilterOptions = {};
  if (args.category) filterOptions.category = args.category;
  if (args.tags) filterOptions.tags = args.tags;
  if (args.priority) filterOptions.priority = args.priority;
  if (args.status) {
    filterOptions.status = args.status;
  } else if (!args.includeDrafts) {
    filterOptions.status = "published";
  }
  if (args.fromDate) filterOptions.fromDate = args.fromDate;
  if (args.toDate) filterOptions.toDate = args.toDate;

  /* Qdrant 벡터 검색 + Typesense 키워드 검색 병렬 실행 */
  const [qdrantSettled, typesenseSettled] = await Promise.allSettled([
    searchQdrant({
      query: args.query,
      store: args.store as "general" | "images" | "files",
      limit: args.limit,
      filterOptions,
      scoreThreshold: args.scoreThreshold,
    }),
    isTypesenseEnabled()
      ? searchDocuments(args.query, args.limit, {
          category: args.category,
          tags: args.tags,
          priority: args.priority,
        })
      : Promise.resolve([]),
  ]);

  const qdrantResults =
    qdrantSettled.status === "fulfilled" ? qdrantSettled.value : [];
  const typesenseResults =
    typesenseSettled.status === "fulfilled" ? typesenseSettled.value : [];
  const vectorSearchFailed = qdrantSettled.status === "rejected";
  if (vectorSearchFailed && typesenseResults.length === 0) {
    throw qdrantSettled.reason;
  }
  const searchWarning = vectorSearchFailed
    ? "벡터 검색에 실패했습니다. 키워드 검색 결과만 표시합니다."
    : typesenseSettled.status === "rejected"
      ? "키워드 검색에 실패했습니다. 벡터 검색 결과만 표시합니다."
      : undefined;

  /* 하이브리드 결과 병합 — ID 기준 중복 제거 + 점수 합산 */
  const mergedMap = new Map<
    string,
    {
      id: string | number;
      qdrantScore: number;
      typesenseScore: number;
      store: string;
      payload: Record<string, unknown> | null | undefined;
      presignedUrl?: string;
      matchType: "vector" | "keyword" | "hybrid";
    }
  >();

  for (const r of qdrantResults) {
    const key = String(r.id);
    mergedMap.set(key, {
      id: r.id,
      qdrantScore: r.score,
      typesenseScore: 0,
      store: r.store,
      payload: r.payload as Record<string, unknown> | null,
      presignedUrl: r.presignedUrl,
      matchType: "vector",
    });
  }

  for (const t of typesenseResults) {
    const key = t.id;
    const existing = mergedMap.get(key);
    if (existing) {
      existing.typesenseScore = t.score;
      existing.matchType = "hybrid";
    } else {
      mergedMap.set(key, {
        id: t.id,
        qdrantScore: 0,
        typesenseScore: t.score,
        store: t.store,
        payload: {
          title: t.title,
          content: t.content,
          category: t.category,
          tags: t.tags,
          priority: t.priority,
          pinned: t.pinned,
          store: t.store,
        },
        matchType: "keyword",
      });
    }
  }

  /* 합산 점수 계산 (벡터 0.6 + 키워드 0.4) 후 정렬 */
  const merged = Array.from(mergedMap.values()).map((m) => {
    const combinedScore =
      m.matchType === "hybrid"
        ? m.qdrantScore * 0.6 + m.typesenseScore * 0.4
        : m.matchType === "vector"
          ? m.qdrantScore
          : m.typesenseScore * 0.8; // 키워드만 있으면 약간 감쇠
    return { ...m, score: combinedScore };
  });

  merged.sort((a, b) => b.score - a.score);

  /* jira-mem federated 병합 (general 경로 전용) — 기본 검색(store 미지정=general) 진입점에서도
   * jira-mem 결과가 노출되도록 한다. store="all"(searchAll)은 이미 자체 병합하므로 여기선 제외하고,
   * images/files 경로는 jira 도메인과 무관하므로 건드리지 않는다(이중 병합/오염 방지).
   * 실패·타임아웃 시 searchJiraMem 이 빈 배열을 반환하므로 try/catch 로 운영 검색을 보호한다.
   * 병합 규칙은 searchAll 의 mergedMap 패턴(`if(!has(id))` — 기존 결과 우선)과 동일하며,
   * jira-mem 항목은 store="jira" 표기를 유지하고 score 내림차순 재정렬 후 slice(limit) 한다.
   * includeJira:false(예: Hermes MAIN 조회 전용 경로)면 jira-mem 을 호출하지 않는다. */
  if (args.store === "general" && args.includeJira && isJiraMemEnabled()) {
    try {
      const jiraResults = await searchJiraMem(args.query, args.limit, filterOptions);
      if (jiraResults.length > 0) {
        /* dedup 키는 복합키(`store:id`). merged 는 전부 운영(general/images/files)이고
           jira 는 store="jira" 라 도메인이 다르다. id 동일성만으로 dedup 하면 UUID 충돌
           (확률~0) 시 jira 결과가 조용히 드롭되는 취약점이 있어 복합키로 분리한다.
           운영 결과끼리는 store 표기가 같으므로 복합키여도 기존 동작과 동일(동등성 무회귀).
           jira score 는 raw cosine, 운영은 hybrid(vector0.6+keyword0.4)지만 동일 bge-m3
           임베딩이라 근사 비교 가능하다는 전제로 score 정렬에 섞는다 — C2 Jaccard@10 0.994
           확인됨, 급격한 정규화 변경 금지(향후 RRF 검토). */
        const seen = new Set(merged.map((m) => `${m.store}:${m.id}`));
        for (const j of jiraResults) {
          const key = `${j.store}:${j.id}`;
          /* 기존(qdrant/typesense) 결과 우선 — 동일 복합키는 jira 가 채우지 않는다 */
          if (!seen.has(key)) {
            seen.add(key);
            merged.push({
              id: j.id,
              qdrantScore: 0,
              typesenseScore: 0,
              store: j.store, // "jira" 표기 유지
              payload: j.payload as Record<string, unknown> | null | undefined,
              presignedUrl: undefined,
              matchType: "vector",
              score: j.score ?? 0,
            });
          }
        }
        /* jira 병합분을 포함해 score 내림차순 재정렬 — slice(limit)는 아래 formatted 단계에서 수행 */
        merged.sort((a, b) => b.score - a.score);
      }
    } catch {
      /* jira-mem 실패 시 무시 — 운영 기본 검색 보호 */
    }
  }

  const formatted = merged.slice(0, args.limit).map((r) => {
    const payload = r.payload as Record<string, unknown> | null;
    return {
      id: r.id,
      score: Math.round(r.score * 1000) / 1000,
      store: r.store,
      matchType: r.matchType,
      title: payload?.title || payload?.originalName || "(제목 없음)",
      content:
        typeof payload?.content === "string"
          ? payload.content.length > 200
            ? payload.content.substring(0, 200) + "..."
            : payload.content
          : "",
      category: payload?.category,
      priority: payload?.priority,
      tags: payload?.tags || [],
      pinned: payload?.pinned ?? false,
      createdAt: payload?.createdAt,
      presignedUrl: r.presignedUrl,
    };
  });

  formatted.sort((a, b) => {
    const aPinned = a.pinned ? 1 : 0;
    const bPinned = b.pinned ? 1 : 0;
    if (bPinned !== aPinned) return bPinned - aPinned;
    return (b.score ?? 0) - (a.score ?? 0);
  });

  if (args.compact) {
    return jsonResponse({
      resultCount: formatted.length,
      ...(searchWarning ? { warning: searchWarning } : {}),
      results: formatted.map((r) => ({
        id: r.id,
        title: r.title,
        score: r.score,
      })),
    } as Record<string, unknown>);
  }

  const response: Record<string, unknown> = {
    query: args.query,
    store: args.store,
    resultCount: formatted.length,
    results: formatted,
    ...(searchWarning ? { warning: searchWarning } : {}),
  };

  if (isEmbeddingOff()) {
    response.notice =
      "임베딩 비활성 상태: 의미 기반 유사도 검색을 사용할 수 없습니다. " +
      "필터 기반 키워드 매칭 결과만 표시됩니다. " +
      "EMBEDDING_PROVIDER를 openai 또는 local로 설정하면 의미 검색이 활성화됩니다.";
  }

  if (isTypesenseEnabled() && typesenseResults.length > 0) {
    response.searchMode = "hybrid";
  }

  return jsonResponse(response);
}
