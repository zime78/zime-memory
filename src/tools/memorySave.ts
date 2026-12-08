/**
 * memory_save 도구
 * store 파라미터에 따라 Qdrant, MinIO+Qdrant, SQLCipher로 라우팅하여 저장한다.
 */

import { z } from "zod";
import {
  buildEmbeddingMetadata,
  generateEmbedding,
  getEmbeddingDimensions,
  requiresSeparateQueryEmbedding,
} from "../services/embeddingService.js";
import { commitMemoryEmbedding, recordMemoryEmbeddingFailure, searchMemories } from "../services/qdrantService.js";
import { saveGeneral, saveFile, saveSecretEntry } from "../services/storeRouter.js";
import type { MemoryPayload } from "../types/index.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { warn } from "../utils/logger.js";
import { config } from "../config.js";
import * as jobQueue from "../services/jobQueue.js";
import { isDaemonAlive } from "../services/daemonHeartbeat.js";
import { computeAiEnrichIdempotencyKey } from "../utils/aiEnrichHash.js";
import { secretTypeSchema } from "../schemas/common.js";
import { getWaitSyncTimeoutMs, type SyncStatus } from "../utils/waitSync.js";
import { isJiraMemEnabled, saveJiraMem } from "../services/jiraMemService.js";

/** memory_save 도구의 입력 스키마 */
export const memorySaveSchema = z.object({
  /**
   * 저장소 타입 (기본: general).
   * "jira" 는 가상 store — jira-mem-api 로 라우팅하기 위한 명시적 지정자이며,
   * 실제 백엔드 저장소(Qdrant/MinIO/SQLCipher)에는 존재하지 않는다.
   */
  store: z
    .enum(["general", "images", "files", "secrets", "jira"])
    .default("general"),

  // === general store 필드 (기존) ===
  /** 저장할 메모리 내용 (general 필수) */
  content: z.string().optional(),
  /** 메모리 제목 (선택) */
  title: z.string().optional(),
  /** 분류용 태그 목록 (Claude Code MCP가 string으로 전달할 경우 array로 변환) */
  tags: z.preprocess(
    (val) => {
      if (Array.isArray(val)) return val;
      if (typeof val === "string") {
        try { const parsed = JSON.parse(val); if (Array.isArray(parsed)) return parsed; } catch {}
        return val.split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      return [];
    },
    z.array(z.string()).default([])
  ),
  /** 메모리 카테고리 */
  category: z
    .enum(["note", "knowledge", "reference", "snippet", "decision", "custom"])
    .default("note"),
  /** 우선순위 */
  priority: z.enum(["low", "medium", "high", "critical"]).default("medium"),
  /** 출처 정보 (선택) */
  source: z.string().optional(),
  /** 메모리 상태 (published: 확정, draft: 임시 저장) */
  status: z.enum(["published", "draft"]).default("published"),
  /**
   * TTL - 메모리 자동 만료 기간 (예: "3d", "12h", "0h"=만료 없음, "permanent"=영구 보존).
   * [P3-10] parseTTL이 수용하는 전체 문법(`\d+d`/`\d+h`) + 특수값("0h"/"permanent")만
   * 입력 단계(zod)에서 허용 — 비표준 값("3w" 등)이 draft 저장 도중 parseTTL throw 로
   * 실패하지 않도록 스키마 검증에서 즉시 거부한다.
   */
  ttl: z
    .string()
    .regex(
      /^(\d+[dh]|0h|permanent)$/,
      "Invalid TTL format. Use like '3d', '12h', '0h' (no expiry) or 'permanent'"
    )
    .default("permanent"),
  /** 메모리 고정 여부 (true: 검색 결과 상단 고정) */
  pinned: z.boolean().default(false),
  /** 상위 메모리 ID (선택) */
  parentId: z.guid().optional(),
  /** 연결 메모리 ID 목록 (선택) */
  relatedIds: z.array(z.guid()).optional(),

  // === images/files store 전용 필드 ===
  /** base64 인코딩된 파일 데이터 */
  fileData: z.string().optional(),
  /** 로컬 파일 경로 (fileData 대안) */
  filePath: z.string().optional(),
  /** MIME 타입 (images/files 필수) */
  mimeType: z.string().optional(),
  /** 원본 파일명 */
  originalName: z.string().optional(),
  /** 파일/이미지 설명 (images/files 필수, 임베딩 생성에 사용) */
  description: z.string().optional(),
  /** 이미지 해상도 (images only, 선택) */
  resolution: z
    .object({ width: z.number().int().positive(), height: z.number().int().positive() })
    .optional(),

  // === secrets store 전용 필드 ===
  /** 시크릿 이름 (secrets 필수) */
  name: z.string().optional(),
  /** 시크릿 값 (secrets 필수) */
  value: z.string().optional(),
  /** 시크릿 유형 */
  secretType: secretTypeSchema.optional(),
  /** 관련 서비스명 */
  service: z.string().optional(),
  /** 시크릿 메모 */
  notes: z.string().optional(),

  /**
   * 응답 축소 모드 (토큰 절약).
   * true 설정 시 응답에서 echo 필드(category/priority/tags/status/pinned),
   * duplicateWarning, relatedMemories, 사람용 message를 제외하고 `{success, id, store}`만 반환한다.
   * 기본 false(전체 응답) — 기존 호출자 호환성 유지.
   */
  compact: z.boolean().default(false),

  /**
   * 큐 분기 모드에서 후속 job(reembed) 완료까지 대기할지 여부.
   * true 시 daemon worker 가 markDone 할 때까지 폴링 (최대 30초).
   * `ZIME_ASYNC_SYNC=false` 또는 daemon 미활성 시 embedding 이 인라인 처리되므로 무시된다.
   * 기본 false — 기존 호출자 호환 (응답 즉시 반환, 응답에 syncStatus:pending 표시).
   */
  waitSync: z.boolean().default(false),
});

/**
 * TTL 문자열을 밀리초로 파싱한다.
 * 지원 형식: "3d" (일), "12h" (시간)
 */
function parseTTL(ttl: string): number {
  const match = ttl.match(/^(\d+)([dh])$/);
  if (!match) throw new Error("Invalid TTL format. Use like '3d' or '12h'");
  const [, amount, unit] = match;
  const ms: Record<string, number> = { d: 86400000, h: 3600000 };
  return parseInt(amount) * ms[unit];
}

export type MemorySaveInput = z.infer<typeof memorySaveSchema>;

/**
 * jira 하이브리드 라우팅 감지 결과.
 * memorySave 내부 로직을 테스트 가능한 순수 함수로 분리한다.
 */
export interface JiraRouteDetection {
  /** args.store === "jira" */
  isJiraStore: boolean;
  /**
   * store=general 이고 tags에 "jira"(대소문자 무시) 또는 "ITSM-숫자" 패턴이 있는 경우 true.
   * secrets(plaintext leak 방지)·images/files(jira-mem 은 텍스트만 전달 → 파일 유실 방지)는 항상 false.
   */
  hasJiraTag: boolean;
}

/**
 * memorySave 의 jira 라우팅 감지 로직을 순수 함수로 추출한다.
 * store/tags 만 검사하며 content/title 은 절대 스캔하지 않는다(오탐 방지).
 * 이 함수는 부작용이 없으므로 단위 테스트에서 직접 호출 가능하다.
 *
 * @param store  저장소 enum 값
 * @param tags   태그 배열 (zod default=[] 적용 후)
 */
export function detectJiraRoute(
  store: MemorySaveInput["store"],
  tags: string[],
): JiraRouteDetection {
  const isJiraStore = store === "jira";
  // tags 기반 감지는 general store 에서만 — secrets 는 plaintext leak 방지(보안),
  // images/files 는 jira-mem 이 content/title/tags 만 전달해 업로드 파일이 조용히 유실되므로 제외
  const hasJiraTag =
    store === "general" &&
    tags.some((t) => {
      const v = String(t).trim();
      return v.toLowerCase() === "jira" || /^ITSM-\d+$/i.test(v);
    });
  return { isJiraStore, hasJiraTag };
}

/**
 * 메모리를 저장하는 핸들러
 * store에 따라 적절한 백엔드로 라우팅한다.
 */
export async function memorySave(args: MemorySaveInput) {
  // ─── jira 하이브리드 라우팅 (가장 먼저 평가) ───
  // 지라 이슈는 운영 zime-memory(memories collection)가 아니라 jira-mem-api(jira_issues collection)에 적재한다.
  // 감지 기준은 args.store / args.tags 뿐 — content/title 의 우연한 ITSM 언급은 절대 스캔하지 않는다(오탐 방지).
  // ⚠️ 보안·유실 방지: general 외 store(secrets/images/files)는 hasJiraTag 에서 제외됨 — detectJiraRoute 참조.
  const { isJiraStore, hasJiraTag } = detectJiraRoute(args.store, args.tags ?? []);
  if (isJiraStore || hasJiraTag) {
    // jira-mem 라우팅은 텍스트 전용 — 파일 입력을 조용히 버리지 않고 명시적으로 거부한다
    if (isJiraStore && (args.fileData || args.filePath)) {
      return errorResponse(
        "jira store 라우팅은 텍스트 전용입니다 — fileData/filePath 는 전달되지 않습니다. " +
          "파일은 --store files 또는 images 로 저장하세요.",
      );
    }
    if (isJiraMemEnabled()) {
      // jira-mem federated 활성 → jira-mem-api 로 라우팅. 실패 시 saveJiraMem 이 throw → errorResponse 로 노출.
      if (!args.content) {
        return errorResponse("jira 라우팅 저장에는 content가 필수입니다.");
      }
      // M3 — category 오염 방지. jira_issues 코퍼스(2557건)는 전량 category:"reference" 이다.
      // 그러나 memorySave 의 zod 스키마는 category.default("note") 라 caller 가 category 를 명시하지
      // 않으면 항상 "note" 가 주입되어 jira 코퍼스 분류가 오염된다. 따라서 jira 라우팅 경로에서는
      // 스키마 기본값("note")을 "caller 미지정"으로 간주하여 코퍼스 기준값 "reference" 로 보정한다.
      // 명시적으로 다른 category(knowledge/reference/snippet/decision/custom)를 보내면 그대로 존중한다.
      const jiraCategory = args.category === "note" ? "reference" : args.category;
      try {
        const jiraResult = await saveJiraMem({
          content: args.content,
          title: args.title,
          tags: args.tags,
          category: jiraCategory,
          priority: args.priority,
        });
        return jsonResponse({ success: true, id: jiraResult.id, store: "jira" });
      } catch (err) {
        // 쓰기 무음 삼킴 금지 — jira-mem 저장 실패를 사용자에게 그대로 노출한다.
        return errorResponse(`jira-mem 저장 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (isJiraStore) {
      // 명시적 --store jira 인데 federated 비활성 → 오저장 방지를 위해 에러 반환.
      return errorResponse("jira store가 요청됐지만 jira-mem federated가 비활성(JIRA_MEM_ENABLED/API_KEY)입니다.");
    }
    // hasJiraTag 만 있고 jira-mem 비활성인 경우: 에러 없이 아래 general 저장으로 fall through.
    // (jira-mem-api 인스턴스 자신(JIRA_MEM_ENABLED=false)이 jira_issues collection 에 정상 적재하도록 보장)
  }

  // ─── secrets store ───
  if (args.store === "secrets") {
    if (!args.name || !args.value || !args.secretType) {
      return errorResponse("secrets store에는 name, value, secretType이 필수입니다.");
    }

    const result = await saveSecretEntry({
      name: args.name,
      value: args.value,
      secretType: args.secretType,
      service: args.service,
      tags: args.tags,
      notes: args.notes,
      expiresAt: args.status === "draft" && args.ttl && args.ttl !== "0h" && args.ttl !== "permanent"
        ? new Date(Date.now() + parseTTL(args.ttl)).toISOString()
        : undefined,
    });

    if (args.compact) {
      return jsonResponse({ success: true, id: result.id, store: "secrets" });
    }
    return jsonResponse({
      success: true,
      id: result.id,
      store: "secrets",
      message: `시크릿이 저장되었습니다: ${args.name} (ID: ${result.id})`,
    });
  }

  // ─── images/files store ───
  if (args.store === "images" || args.store === "files") {
    if ((!args.fileData && !args.filePath) || !args.mimeType || !args.description) {
      return errorResponse(`${args.store} store에는 fileData/filePath, mimeType, description이 필수입니다.`);
    }

    const result = await saveFile({
      store: args.store,
      fileData: args.fileData,
      filePath: args.filePath,
      mimeType: args.mimeType,
      originalName: args.originalName,
      description: args.description,
      tags: args.tags,
      category: args.category,
      priority: args.priority,
      resolution: args.resolution,
    });

    /* images/files 는 storeRouter 가 Qdrant/MinIO 반영까지 동기 처리하므로
     * 후속 비동기 job 이 없다 — syncStatus/reembedStatus 는 항상 skipped 다. */
    if (args.compact) {
      return jsonResponse({
        success: true,
        id: result.id,
        store: args.store,
        syncStatus: "skipped" satisfies SyncStatus,
        reembedStatus: "skipped" satisfies SyncStatus,
      });
    }
    return jsonResponse({
      success: true,
      id: result.id,
      store: args.store,
      objectKey: result.objectKey,
      bucket: result.bucket,
      size: result.size,
      message: `${args.store === "images" ? "이미지" : "파일"}가 저장되었습니다 (ID: ${result.id})`,
      syncStatus: "skipped" satisfies SyncStatus,
      reembedStatus: "skipped" satisfies SyncStatus,
    });
  }

  // ─── general store (기존 동작) ───
  if (!args.content) {
    return errorResponse("general store에는 content가 필수입니다.");
  }

  const status = args.status;
  let expiresAt: string | undefined;
  if (status === "draft" && args.ttl && args.ttl !== "0h" && args.ttl !== "permanent") {
    expiresAt = new Date(Date.now() + parseTTL(args.ttl)).toISOString();
  }

  const textToEmbed = args.title
    ? `${args.title}\n\n${args.content}`
    : args.content;

  // 5a 정책 — compact=true 시 embedding 생략 + reembed job 위임 (daemon 가동 시)
  // compact=false 시 중복 감지 위해 embedding 선행 생성 (기존 흐름)
  let vector: number[] | undefined;
  let duplicateWarning: { similarId: string | number; similarTitle: string; score: number } | undefined;
  let relatedMemories: Array<{ id: string | number; title: string; score: number }> = [];

  if (!args.compact) {
    // 기존 흐름 — 중복 감지 + 관련 메모리 위해 embedding 인라인 생성
    vector = await generateEmbedding(textToEmbed, "document");
    try {
      const searchVector = requiresSeparateQueryEmbedding()
        ? await generateEmbedding(textToEmbed, "query")
        : vector;
      // 두 검색을 병렬로 실행하여 직렬 대기 시간(~50~100ms)을 절감한다.
      const [similar, related] = await Promise.all([
        searchMemories(searchVector, 1, { store: "general" }, 0.9),
        searchMemories(searchVector, 3, { store: "general" }, 0.5),
      ]);

      // 중복 감지: 유사도 0.9 이상인 기존 메모리가 있는지 확인
      if (similar.length > 0) {
        const similarPayload = similar[0].payload as Record<string, unknown> | null;
        duplicateWarning = {
          similarId: similar[0].id,
          similarTitle: (similarPayload?.title as string) || "(제목 없음)",
          score: Math.round(similar[0].score * 1000) / 1000,
        };
      }

      // 관련 메모리 추천: 유사도 0.5 이상 0.9 미만인 메모리를 최대 3건
      relatedMemories = related
        .filter((r) => r.score < 0.9)
        .map((r) => {
          const p = r.payload as Record<string, unknown> | null;
          return {
            id: r.id,
            title: (p?.title as string) || "(제목 없음)",
            score: Math.round(r.score * 1000) / 1000,
          };
        });
    } catch {
      // 중복 감지 또는 관련 메모리 검색 실패 시 저장은 계속 진행한다
    }
  }
  // compact=true 면 vector 는 undefined — 아래에서 daemon 활성 여부에 따라 분기

  // daemon 활성 + compact 면 placeholder vector 로 저장 후 reembed job 에 위임
  const useReembedJob = args.compact && config.asyncSync.enabled && (await isDaemonAlive());

  let saveVector: number[];
  if (vector) {
    // compact=false — 중복 감지에서 이미 생성한 벡터 재사용 (임베딩 서버 이중 호출 방지)
    saveVector = vector;
  } else if (useReembedJob) {
    // compact=true + daemon 가동 — placeholder zero vector 로 저장 후 reembed job 으로 갱신
    // 현재 provider 차원과 동일한 placeholder 를 사용해 collection dim 불일치를 피한다.
    saveVector = new Array(getEmbeddingDimensions()).fill(0);
  } else {
    // compact=true + daemon 미가동 — inline embedding fallback
    saveVector = await generateEmbedding(textToEmbed, "document");
  }

  const embeddingMetadata = buildEmbeddingMetadata(useReembedJob ? "pending" : "synced");
  // saveGeneral에 위임 — 사전 계산된 벡터를 전달하여 임베딩 서버 이중 호출 방지
  const saveResult = await saveGeneral({
    content: args.content,
    title: args.title,
    tags: args.tags,
    category: args.category,
    priority: args.priority,
    source: args.source,
    status,
    ttl: args.ttl,
    expiresAt,
    pinned: args.pinned,
    parentId: args.parentId,
    relatedIds: args.relatedIds,
    precomputedVector: saveVector,
    embeddingMetadata,
  });

  const id = saveResult.id;

  // 저장 후처리 — daemon 활성 시 reembed / ai_enrich job 을 큐에 위임한다.
  // syncStatus 는 이 후속 job 전체의 진행 상태를 요약한다 (적재된 job 이 없으면 skipped).
  let syncStatus: SyncStatus = "skipped";
  let reembedStatus: SyncStatus = "skipped";
  let syncWarning: string | undefined;
  let reembedJobId: string | undefined;
  if (useReembedJob) {
    try {
      reembedJobId = await jobQueue.enqueue({
        kind: "reembed",
        memoryId: id,
        store: "general",
        payload: { memoryId: id, store: "general", text: textToEmbed },
      });
      reembedStatus = syncStatus = "pending";
    } catch (err) {
      warn(`[memorySave] reembed 등록 실패, 인라인 임베딩 시도: ${err}`);
      const saved = { title: args.title, content: args.content, embed_revision: embeddingMetadata.embed_revision };
      try {
        const embedded = await generateEmbedding(textToEmbed, "document");
        if (!await commitMemoryEmbedding(id, embedded, saved)) {
          return errorResponse(`저장 후 본문이 변경되었습니다 (ID: ${id}). 최신 내용을 확인하세요.`);
        }
        reembedStatus = syncStatus = "synced";
      } catch (fallbackErr) {
        warn(`[memorySave] 인라인 임베딩 실패: ${fallbackErr}`);
        try {
          await recordMemoryEmbeddingFailure(id, saved);
        } catch (markErr) {
          warn(`[memorySave] 임베딩 실패 상태 기록 실패 (${id}): ${markErr}`);
        }
        return errorResponse(
          `메모는 저장됐으나 검색용 임베딩에 실패했습니다 (ID: ${id}). 서비스 복구 후 이 ID에 전체 본문을 다시 update 하세요.`,
        );
      }
    }
  }

  if (reembedJobId || (!useReembedJob && config.asyncSync.enabled && (await isDaemonAlive()))) {
    try {
      await jobQueue.enqueue({
        kind: "ai_enrich",
        memoryId: id,
        store: "general",
        payload: {
          memoryId: id,
          store: "general",
          idempotencyKey: computeAiEnrichIdempotencyKey(id, args.content),
          contentRaw: args.content,
          parentId: args.parentId,
        },
      });
    } catch (err) {
      warn(`[memorySave] ai_enrich 등록 실패: ${err}`);
    }
  }

  if (args.waitSync && reembedJobId) {
    try {
      reembedStatus = syncStatus = await jobQueue.waitForJobOutcome(reembedJobId, getWaitSyncTimeoutMs());
      if (syncStatus === "timeout") syncWarning = "waitSync timeout";
      if (syncStatus === "failed") syncWarning = "임베딩 재시도에 실패했습니다. 큐의 실패 작업을 확인하세요.";
    } catch (err) {
      warn(`[memorySave] reembed 완료 확인 실패: ${err}`);
      syncWarning = "임베딩 작업이 등록되었습니다. 완료 여부는 큐 상태에서 확인하세요.";
    }
  }

  if (args.compact) {
    return jsonResponse({
      success: true,
      id,
      store: "general",
      syncStatus,
      reembedStatus,
      ...(syncWarning ? { warning: syncWarning } : {}),
    });
  }

  const result: Record<string, unknown> = {
    success: true,
    id,
    store: "general",
    message: `메모리가 저장되었습니다 (ID: ${id})`,
    category: args.category,
    priority: args.priority,
    tags: args.tags,
    status,
    pinned: args.pinned,
    syncStatus,
    reembedStatus,
    ...(syncWarning ? { warning: syncWarning } : {}),
  };

  if (duplicateWarning) {
    result.duplicateWarning = duplicateWarning;
  }

  if (relatedMemories.length > 0) {
    result.relatedMemories = relatedMemories;
  }

  return jsonResponse(result);
}
