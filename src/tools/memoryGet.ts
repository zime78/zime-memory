/**
 * memory_get 도구
 * ID로 단일 메모리를 조회한다. 내용을 잘라내지 않고 전체를 반환한다.
 */

import { z } from "zod";
import { getMemoryById, searchMemories } from "../services/qdrantService.js";
import { getByStore } from "../services/storeRouter.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { config } from "../config.js";
import * as jobQueue from "../services/jobQueue.js";
import { assertStoreMatches } from "../utils/storeGuard.js";
import { getJiraMem } from "../services/jiraMemService.js";

/** memory_get 도구의 입력 스키마 */
export const memoryGetSchema = z.object({
  /**
   * 저장소 타입 (기본: general).
   * "jira" 는 가상 store — 운영 memories collection 이 아니라 jira-mem-api(jira_issues)로
   * federated 조회하기 위한 명시적 지정자. (memorySave 의 store enum 과 동일 패턴)
   */
  store: z.enum(["general", "images", "files", "secrets", "jira"]).default("general"),
  /** 조회할 메모리의 UUID (필수) */
  id: z.guid("유효한 UUID 형식이어야 합니다"),
  /**
   * 응답 축소 모드 (토큰 절약).
   * true 설정 시 {id, title, content, store}만 반환하고
   * relatedMemories/linkedMemories 조회를 생략한다 (Qdrant 왕복 제거).
   * 기본 false — 기존 호출자 호환.
   */
  compact: z.boolean().default(false),
});

export type MemoryGetInput = z.infer<typeof memoryGetSchema>;

/**
 * ID로 메모리를 조회하여 전체 페이로드를 반환한다.
 * 내용을 잘라내지 않고 전체 content를 포함한다.
 *
 * @param args - 조회할 메모리 ID
 * @returns MCP 응답 형식의 메모리 상세 정보
 */
export async function memoryGet(args: MemoryGetInput) {
  // ─── jira store (federated) ───
  // ⚠️ 운영 memories collection 을 절대 조회하지 않는다. jira 아이템은 jira-mem-api(jira_issues)에만
  //    존재하므로 운영 qdrant 를 보면 항상 false not-found 가 된다. jira-mem-api 로 직접 위임한다.
  if (args.store === "jira") {
    try {
      const jiraResult = await getJiraMem(args.id);
      if (!jiraResult.found || !jiraResult.payload) {
        return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
      }
      const p = jiraResult.payload;
      // compact 모드: jira-mem-api 가 이미 {id,title,content,store} 로 축소해 주거나, 그렇지 않으면 여기서 축소
      if (args.compact) {
        return jsonResponse({
          id: p.id ?? args.id,
          title: p.title ?? "(제목 없음)",
          content: p.content ?? "",
          store: "jira",
        });
      }
      // 전체 페이로드를 그대로 반환 (store:"jira" 는 getJiraMem 이 주입). 관련/연결 메모리 추천은 미지원.
      return jsonResponse(p);
    } catch (err) {
      // federated 조회 실패는 사용자에게 노출 — false not-found 로 위장하지 않는다.
      return errorResponse(`jira-mem 조회 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ─── secrets store ───
  if (args.store === "secrets") {
    /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
    const { isSqlcipherReady, initSqlcipher } = await import("../services/sqlcipherService.js");
    if (!isSqlcipherReady()) {
      try {
        await initSqlcipher();
      } catch {
        return errorResponse("SQLCipher가 초기화되지 않았습니다. ZIME_ENCRYPTION_KEY 환경변수를 확인하세요.");
      }
    }
    const storeResult = await getByStore("secrets", args.id);
    if (!storeResult.found) {
      return errorResponse(`시크릿을 찾을 수 없습니다 (ID: ${args.id})`);
    }
    if (args.compact) {
      const data = storeResult.data as Record<string, unknown>;
      return jsonResponse({
        id: data.id,
        title: data.name,
        value: data.value,
        store: "secrets",
      });
    }
    return jsonResponse({ ...storeResult.data as Record<string, unknown>, store: "secrets" });
  }

  // ─── general/images/files store ───
  // compact 모드에서는 관련/연결 메모리 조회가 불필요하므로 벡터도 생략
  const result = await getMemoryById(args.id, !args.compact);

  if (!result) {
    return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
  }

  const payload = result.payload as Record<string, unknown> | null;
  try {
    assertStoreMatches(payload, args.store);
  } catch (err) {
    return errorResponse(err instanceof Error ? err.message : String(err));
  }

  // compact 모드 조기 반환 — 관련 메모리 조회 Qdrant 왕복 생략
  if (args.compact) {
    return jsonResponse({
      id: result.id,
      title: payload?.title || "(제목 없음)",
      content: payload?.content ?? "",
      store: (payload?.store as string) || "general",
      embeddingStatus: payload?.embed_status,
    });
  }

  // 관련 메모리 추천: 벡터로 유사도 0.5 이상인 메모리를 검색하고 자기 자신을 제외한다
  let relatedMemories: Array<{ id: string | number; title: string; score: number }> = [];
  if (result.vector && result.vector.length > 0) {
    try {
      const related = await searchMemories(result.vector, 4, undefined, 0.5);
      relatedMemories = related
        .filter((r) => String(r.id) !== String(args.id))
        .slice(0, 3)
        .map((r) => {
          const p = r.payload as Record<string, unknown> | null;
          return {
            id: r.id,
            title: (p?.title as string) || "(제목 없음)",
            score: Math.round(r.score * 1000) / 1000,
          };
        });
    } catch {
      // 관련 메모리 검색 실패 시 조회는 계속 진행한다
    }
  }

  // 명시적 연결 메모리의 제목을 조회한다
  let linkedMemories: Array<{ id: string; title: string }> = [];
  const relatedIds = (payload?.relatedIds as string[]) || [];
  if (relatedIds.length > 0) {
    const fetches = relatedIds.slice(0, 10).map(async (rid) => {
      try {
        const linked = await getMemoryById(rid);
        if (linked) {
          const lp = linked.payload as Record<string, unknown> | null;
          return { id: rid, title: (lp?.title as string) || "(제목 없음)" };
        }
      } catch { /* skip */ }
      return null;
    });
    linkedMemories = (await Promise.all(fetches)).filter((m): m is { id: string; title: string } => m !== null);
  }

  // images/files인 경우 presigned URL 생성
  let presignedUrl: string | undefined;
  const payloadStore = (payload?.store as string) || "general";
  if (
    (payloadStore === "images" || payloadStore === "files") &&
    payload?.objectKey &&
    payload?.bucket
  ) {
    try {
      /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 MinIO lazy-init */
      const { getPresignedUrl, isMinioReady, initMinio } = await import("../services/minioService.js");
      if (!isMinioReady()) {
        try {
          await initMinio();
        } catch {
          /* init 실패 시 presigned URL 생략 — 메타데이터만 반환 */
        }
      }
      if (isMinioReady()) {
        presignedUrl = await getPresignedUrl(
          payload.bucket as string,
          payload.objectKey as string,
        );
      }
    } catch { /* presigned URL 생성 실패는 무시 — 메타데이터만 반환 */ }
  }

  const response: Record<string, unknown> = {
    id: result.id,
    store: payloadStore,
    title: payload?.title || "(제목 없음)",
    content: payload?.content ?? "",
    category: payload?.category,
    priority: payload?.priority,
    tags: payload?.tags || [],
    pinned: payload?.pinned ?? false,
    source: payload?.source,
    status: payload?.status,
    ttl: payload?.ttl,
    expiresAt: payload?.expiresAt,
    parentId: payload?.parentId,
    relatedIds: payload?.relatedIds || [],
    createdAt: payload?.createdAt,
    updatedAt: payload?.updatedAt,
    embeddingStatus: payload?.embed_status,
  };

  // images/files 전용 필드
  if (payloadStore === "images" || payloadStore === "files") {
    response.objectKey = payload?.objectKey;
    response.originalName = payload?.originalName;
    response.mimeType = payload?.mimeType;
    response.fileSize = payload?.fileSize;
    response.bucket = payload?.bucket;
    response.description = payload?.description;
    response.resolution = payload?.resolution;
    if (presignedUrl) response.presignedUrl = presignedUrl;
  }

  if (linkedMemories.length > 0) {
    response.linkedMemories = linkedMemories;
  }

  if (relatedMemories.length > 0) {
    response.relatedMemories = relatedMemories;
  }

  /* 큐 분기 시 후속 job(reembed 등)이 아직 처리 전일 수 있음 → jobQueue 조회로 syncStatus 합산.
   * 활성 job 이 있으면 pending, 없으면 skipped. */
  if (config.asyncSync.enabled) {
    try {
      const job = await jobQueue.queryByMemoryId(String(args.id));
      response.syncStatus = job ? "pending" : "skipped";
    } catch {
      response.syncStatus = "skipped";
    }
  }

  return jsonResponse(response);
}
