/**
 * memory_update 도구
 * 기존 메모리의 내용, 제목, 태그, 카테고리, 우선순위, 출처를 수정한다.
 */

import { z } from "zod";
import { buildEmbeddingMetadata, generateEmbedding } from "../services/embeddingService.js";
import { tmark } from "../utils/timing.js";
import {
  commitMemoryEmbedding,
  getMemoryById,
  mergeMemoryPayload,
  recordMemoryEmbeddingFailure,
  replaceMemoryIfUnchanged,
} from "../services/qdrantService.js";
import type { MemoryPayload } from "../types/index.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { warn } from "../utils/logger.js";
import { config } from "../config.js";
import * as jobQueue from "../services/jobQueue.js";
import { isDaemonAlive } from "../services/daemonHeartbeat.js";
import { secretTypeSchema } from "../schemas/common.js";
import { assertStoreMatches, StoreMismatchError } from "../utils/storeGuard.js";
import { getWaitSyncTimeoutMs, type SyncStatus } from "../utils/waitSync.js";
import { ensureSqlcipherReady, SQLCIPHER_NOT_READY_MESSAGE } from "../services/lazyInit.js";
import { updateJiraMem } from "../services/jiraMemService.js";

/** memory_update 도구의 입력 스키마 */
export const memoryUpdateSchema = z
  .object({
    /**
     * 대상 스토어 (기본: general).
     * "jira" 는 가상 store — 운영 memories collection 이 아니라 jira-mem-api(jira_issues)로
     * federated 수정하기 위한 명시적 지정자.
     */
    store: z.enum(["general", "images", "files", "secrets", "jira"]).default("general"),
    /** 수정할 메모리의 UUID (필수) */
    id: z.guid("유효한 UUID 형식이어야 합니다"),
    /** 수정할 내용 (선택) */
    content: z.string().min(1, "내용은 비어있을 수 없습니다").optional(),
    /**
     * 기존 content 끝에 이어붙일 텍스트 (선택).
     * - content 와 상호배타 — 동시 지정 시 schema 에서 거부.
     * - 단일 atomic 업데이트로 처리 (worker 측 GET→concat→PUT 회피).
     * - secrets store 는 평문 정책상 무시된다.
     * §A.2 PR-2 — AI enrichment 전환 계획의 사전 PR.
     */
    appendContent: z.string().min(1, "추가할 내용은 비어있을 수 없습니다").optional(),
    /** 수정할 제목 (선택) */
    title: z.string().optional(),
    /**
     * images/files store 전용 — 검색 텍스트(description) 수정 (선택, D7).
     * images/files 의 임베딩 텍스트는 `description || content` 라 content 만 바꿔서는 검색에 반영되지 않는다.
     * 바꾸면 새 description 으로 재임베딩한다. 다른 store 는 아래 refine 에서 거부한다(조용히 버리지 않는다).
     */
    description: z.string().min(1, "설명은 비어있을 수 없습니다").optional(),
    /** 수정할 태그 목록 (선택, Claude Code MCP가 string으로 전달할 경우 array로 변환) */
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
    /** 수정할 카테고리 (선택) */
    category: z
      .enum(["note", "knowledge", "reference", "snippet", "decision", "custom"])
      .optional(),
    /** 수정할 우선순위 (선택) */
    priority: z.enum(["low", "medium", "high", "critical"]).optional(),
    /** 수정할 출처 정보 (선택) */
    source: z.string().optional(),
    /** 수정할 상태 (published로 변경 시 expiresAt 제거) */
    status: z.enum(["published", "draft"]).optional(),
    /**
     * 수정할 TTL (draft 상태에서만 유효, expiresAt 재계산).
     * [P3-10] parseTTL이 수용하는 전체 문법(`\d+d`/`\d+h`) + 특수값("0h"/"permanent")만
     * 입력 단계(zod)에서 허용 — 비표준 값("3w" 등)이 update 작업 도중 parseTTL throw 로
     * 실패하지 않도록 스키마 검증에서 즉시 거부한다 (memorySave 와 동일 패턴).
     */
    ttl: z
      .string()
      .regex(
        /^(\d+[dh]|0h|permanent)$/,
        "Invalid TTL format. Use like '3d', '12h', '0h' (no expiry) or 'permanent'"
      )
      .optional(),
    /** 고정 여부 수정 (선택) */
    pinned: z.boolean().optional(),
    /** 상위 메모리 ID (선택, nullable) */
    parentId: z.guid().optional(),
    /** 연결 메모리 ID 목록 (선택) */
    relatedIds: z.array(z.guid()).optional(),
    /**
     * secrets store 전용 — 시크릿 평문 값 직접 수정 (선택).
     * SQLCipher updateSecret 의 value 컬럼으로 라우팅된다.
     * security.md §1 평문 로그 금지 정책 유지.
     */
    value: z.string().optional(),
    /**
     * secrets store 전용 — 시크릿 표시 이름 직접 수정 (선택).
     * SQLCipher updateSecret 의 name 컬럼으로 라우팅된다.
     */
    name: z.string().optional(),
    /**
     * secrets store 전용 — 시크릿 분류 직접 수정 (선택).
     * SQLCipher updateSecret 의 secret_type 컬럼으로 라우팅된다.
     */
    secretType: secretTypeSchema.optional(),
    /**
     * 응답 축소 모드 (토큰 절약).
     * true 설정 시 {success, id}만 반환한다. 기본 false — 기존 호출자 호환.
     */
    compact: z.boolean().default(false),
    /**
     * 큐 분기 모드에서 후속 job(reembed) 완료까지 대기할지 여부.
     * `ZIME_ASYNC_SYNC=false` 또는 daemon 미활성 시 embedding 이 인라인 처리되므로 무시된다.
     */
    waitSync: z.boolean().default(false),
  })
  .refine(
    (data) => {
      const { id, store, compact, waitSync, ...rest } = data;
      void id; void store; void compact; void waitSync;
      return Object.values(rest).some((v) => v !== undefined);
    },
    { message: "id 외에 최소 하나의 수정 필드가 필요합니다" }
  )
  .refine(
    /* content 와 appendContent 동시 지정 금지 — append 의도가 모호해진다.
     * §A.2 PR-2 — 단일 atomic 업데이트 의미 보존. */
    (data) => !(data.content !== undefined && data.appendContent !== undefined),
    { message: "content 와 appendContent 는 동시에 사용할 수 없습니다" }
  )
  .refine(
    /* D7: description 은 images/files 의 검색 텍스트다 — general·secrets·jira 는 쓰는 곳이 없어 조용히 버려지므로 거부한다 */
    (data) => data.description === undefined || data.store === "images" || data.store === "files",
    { message: "description 은 images/files store 에서만 수정할 수 있습니다" }
  );

/**
 * TTL 문자열을 밀리초로 파싱한다.
 * 지원 형식: "3d" (일), "12h" (시간)
 *
 * @param ttl - TTL 문자열
 * @returns 밀리초 값
 */
function parseTTL(ttl: string): number {
  const match = ttl.match(/^(\d+)([dh])$/);
  if (!match) throw new Error("Invalid TTL format. Use like '3d' or '12h'");
  const [, amount, unit] = match;
  const ms: Record<string, number> = { d: 86400000, h: 3600000 };
  return parseInt(amount) * ms[unit];
}

export type MemoryUpdateInput = z.infer<typeof memoryUpdateSchema>;

/**
 * 기존 메모리를 조회하고, 전달된 필드만 병합하여 업데이트한다.
 * content 또는 title이 변경된 경우 임베딩을 재생성한다.
 *
 * @param args - 수정할 메모리 ID와 변경 필드
 * @returns MCP 응답 형식의 수정 결과
 */
export async function memoryUpdate(args: MemoryUpdateInput) {
  tmark("memoryUpdate:enter");

  // ─── jira store (federated 수정) ───
  // ⚠️ 운영 memories collection 을 절대 건드리지 않는다. jira 아이템은 jira-mem-api(jira_issues)에만
  //    존재하므로 jira-mem-api memory_update 로 직접 위임한다.
  if (args.store === "jira") {
    try {
      // appendContent: jira-mem-api 는 네이티브 append 미지원 → 기존 content 를 조회해 합성 후 content 로 전송.
      let resolvedContent = args.content;
      if (args.appendContent !== undefined) {
        const { getJiraMem } = await import("../services/jiraMemService.js");
        const existing = await getJiraMem(args.id);
        if (!existing.found || !existing.payload) {
          return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
        }
        const base = (existing.payload.content as string | undefined) ?? "";
        resolvedContent = base.length > 0 ? `${base}\n${args.appendContent}` : args.appendContent;
      }
      const jiraResult = await updateJiraMem(args.id, {
        content: resolvedContent,
        title: args.title,
        tags: args.tags,
        category: args.category,
        priority: args.priority,
        source: args.source,
        status: args.status,
      });
      if (args.compact) return jsonResponse({ success: true, id: args.id });
      return jsonResponse({
        success: jiraResult.success,
        id: args.id,
        store: "jira",
        message: `메모리가 수정되었습니다 (ID: ${args.id})`,
        ...(jiraResult.updatedFields ? { updatedFields: jiraResult.updatedFields } : {}),
      });
    } catch (err) {
      // federated 수정 실패는 사용자에게 노출 — 무음 삼킴 금지.
      return errorResponse(`jira-mem 수정 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // secrets store는 SQLCipher updateByStore로 위임한다
  if (args.store === "secrets") {
    /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
    try {
      await ensureSqlcipherReady();
    } catch {
      return errorResponse(SQLCIPHER_NOT_READY_MESSAGE);
    }
    const { updateByStore } = await import("../services/storeRouter.js");
    const updates: Record<string, unknown> = {};
    /* 명시적 secrets 옵션(--value/--name/--secret-type) 우선, 폴백으로 일반 메모 옵션 매핑.
     * security.md §1 — 평문 로그 금지: updates 객체는 logger 에 직접 노출하지 않는다. */
    if (args.value !== undefined) updates.value = args.value;
    else if (args.content !== undefined) updates.value = args.content;
    if (args.name !== undefined) updates.name = args.name;
    else if (args.title !== undefined) updates.name = args.title;
    if (args.secretType !== undefined) updates.secretType = args.secretType;
    if (args.tags !== undefined) updates.tags = args.tags;
    if (args.source !== undefined) updates.notes = args.source;
    const ok = await updateByStore("secrets", args.id, updates);
    if (!ok) {
      return errorResponse(`시크릿을 찾을 수 없습니다 (ID: ${args.id})`);
    }
    if (args.compact) return jsonResponse({ success: true, id: args.id });
    return jsonResponse({ success: true, id: args.id, message: `시크릿이 수정되었습니다 (ID: ${args.id})` });
  }

  // images/files store는 storeRouter.updateByStore로 위임한다
  if (args.store === "images" || args.store === "files") {
    // appendContent 사용 시 existing.content 와 updatedAt 을 확보한다 (optimistic lock 용)
    let imagesExistingContent: string | undefined;
    let imagesExistingUpdatedAt: string | undefined;
    try {
      const imagesExisting = await getMemoryById(args.id);
      const imagesPayload = imagesExisting?.payload as Record<string, unknown> | null | undefined;
      imagesExistingContent = imagesPayload?.content as string | undefined;
      imagesExistingUpdatedAt = imagesPayload?.updatedAt as string | undefined;
    } catch { /* 기존 payload 확보 실패는 무시 — appendContent 는 빈 본문 기준으로 진행 */ }

    const { updateByStore } = await import("../services/storeRouter.js");
    const updates: Record<string, unknown> = {};
    if (args.content !== undefined) updates.content = args.content;
    if (args.title !== undefined) updates.title = args.title;
    /* D7: description 은 images/files 의 임베딩 텍스트 — updateByStore 가 새 값으로 재임베딩한다 */
    if (args.description !== undefined) updates.description = args.description;
    if (args.tags !== undefined) updates.tags = args.tags;
    if (args.category !== undefined) updates.category = args.category;
    if (args.priority !== undefined) updates.priority = args.priority;
    if (args.source !== undefined) updates.source = args.source;
    /* appendContent — existing content + "\n" + appendContent 로 병합.
     * optimistic lock: updateByStore 호출 직전 updatedAt 재검사, 변경되었으면 재시도. */
    if (args.appendContent !== undefined) {
      const baseContent = imagesExistingContent ?? "";
      updates.content = baseContent.length > 0
        ? `${baseContent}\n${args.appendContent}`
        : args.appendContent;
    }

    /* optimistic lock 재시도 루프 — appendContent 케이스에만 적용.
     * 기존 단일 update 경로는 영향 없음. */
    const maxAttempts = args.appendContent !== undefined ? 3 : 1;
    let ok = false;
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (args.appendContent !== undefined && attempt > 0) {
        /* 재시도 시 최신 content/updatedAt 으로 다시 합쳐야 한다 */
        try {
          const refreshed = await getMemoryById(args.id);
          const refreshedPayload = refreshed?.payload as Record<string, unknown> | null | undefined;
          const refreshedContent = refreshedPayload?.content as string | undefined;
          imagesExistingUpdatedAt = refreshedPayload?.updatedAt as string | undefined;
          const baseContent = refreshedContent ?? "";
          updates.content = baseContent.length > 0
            ? `${baseContent}\n${args.appendContent}`
            : args.appendContent;
        } catch (refreshErr) {
          lastErr = refreshErr;
          continue;
        }
      } else if (args.appendContent !== undefined && attempt === 0) {
        /* 첫 시도 직전에도 lock 검사 — fetch 와 updateByStore 사이 race 방지 */
        try {
          const lockCheck = await getMemoryById(args.id);
          const lockPayload = lockCheck?.payload as Record<string, unknown> | null | undefined;
          const lockUpdatedAt = lockPayload?.updatedAt as string | undefined;
          if (
            imagesExistingUpdatedAt !== undefined &&
            lockUpdatedAt !== undefined &&
            imagesExistingUpdatedAt !== lockUpdatedAt
          ) {
            /* 다른 업데이트가 끼어듦 — 다음 attempt 에서 재합성 */
            imagesExistingUpdatedAt = lockUpdatedAt;
            const baseContent = (lockPayload?.content as string | undefined) ?? "";
            updates.content = baseContent.length > 0
              ? `${baseContent}\n${args.appendContent}`
              : args.appendContent;
          }
        } catch { /* lock 검사 실패는 다음 attempt 에서 재시도 */ }
      }
      try {
        ok = await updateByStore(args.store, args.id, updates);
        break;
      } catch (err) {
        /* D8: store 불일치는 재시도해도 같은 클라이언트 입력 문제 — errorResponse(exit 1)로 돌려준다(HTTP 500 방지) */
        if (err instanceof StoreMismatchError) return errorResponse(err.message);
        lastErr = err;
        if (attempt === maxAttempts - 1) throw err;
      }
    }
    if (!ok) {
      if (lastErr) throw lastErr;
      return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
    }

    /* images/files 는 updateByStore 가 Qdrant/MinIO 반영까지 동기 처리하므로
     * 후속 비동기 job 이 없다 — syncStatus/reembedStatus 는 항상 skipped 다. */
    if (args.compact) return jsonResponse({ success: true, id: args.id, syncStatus: "skipped" satisfies SyncStatus, reembedStatus: "skipped" satisfies SyncStatus });
    return jsonResponse({ success: true, id: args.id, message: `메모리가 수정되었습니다 (ID: ${args.id})`, syncStatus: "skipped" satisfies SyncStatus, reembedStatus: "skipped" satisfies SyncStatus });
  }

  // general store — 기존 Qdrant 동작 유지
  // content/title/appendContent 변경 시 임베딩 재생성 필요 (appendContent 도 content 본문 변경)
  const needsReembed =
    args.content !== undefined ||
    args.title !== undefined ||
    args.appendContent !== undefined;
  // payload 만 필요 — vector 는 reembed job 이 별도 처리하거나 fallback 인라인 흐름이 처리
  tmark("memoryUpdate:before-getMemoryById");
  let existing = await getMemoryById(args.id, false);
  tmark("memoryUpdate:after-getMemoryById");

  if (!existing) {
    return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
  }

  /* appendContent 케이스 — race 좁히기 위한 optimistic lock 사전 검사.
   * 첫 fetch 직후 한 번 더 조회해 updatedAt 일치 확인. 다르면 최신 payload 로 교체.
   * §A.2 PR-2 — race window 축소가 목적. */
  if (args.appendContent !== undefined) {
    let attempts = 0;
    while (attempts < 3) {
      const recheck = await getMemoryById(args.id, false);
      if (!recheck) break;
      const a = (existing.payload as Record<string, unknown>).updatedAt;
      const b = (recheck.payload as Record<string, unknown>).updatedAt;
      if (a === b) break;
      existing = recheck;
      attempts++;
    }
  }

  const existingPayload = existing.payload as Record<string, unknown>;
  try {
    assertStoreMatches(existingPayload, "general");
  } catch (err) {
    return errorResponse(err instanceof Error ? err.message : String(err));
  }
  const now = new Date().toISOString();

  // status/ttl/expiresAt 계산
  const mergedStatus = args.status ?? (existingPayload.status as MemoryPayload["status"]);
  let mergedTtl = args.ttl !== undefined ? args.ttl : (existingPayload.ttl as string | undefined);
  let mergedExpiresAt = existingPayload.expiresAt as string | undefined;

  // status를 "published"로 변경하면 expiresAt과 ttl을 제거한다
  if (args.status === "published") {
    mergedExpiresAt = undefined;
    mergedTtl = undefined;
  }

  // ttl 변경 — "0h"/"permanent"(만료 없음)는 기존 expiresAt 제거(C2: 남으면 TTL 정리가 draft 를 삭제), 그 외는 draft 일 때 재계산
  if (args.ttl !== undefined && (mergedStatus === "draft" || args.ttl === "0h" || args.ttl === "permanent")) {
    mergedExpiresAt = args.ttl === "0h" || args.ttl === "permanent" ? undefined : new Date(Date.now() + parseTTL(args.ttl)).toISOString();
  }

  /* content 결정 우선순위: appendContent > content > 기존값 유지.
   * appendContent 면 기존 content 끝에 "\n" + appendContent 를 이어붙인다. */
  const existingContent = (existingPayload.content as string | undefined) ?? "";
  let mergedContent: string;
  if (args.appendContent !== undefined) {
    mergedContent = existingContent.length > 0
      ? `${existingContent}\n${args.appendContent}`
      : args.appendContent;
  } else if (args.content !== undefined) {
    mergedContent = args.content;
  } else {
    mergedContent = existingContent;
  }

  // 기존 페이로드 전체를 보존한 뒤 명시적 변경 필드를 병합한다.
  // sourceType/reembedAt 등 과거 메타데이터도 whitelist 재구성으로 유실하지 않는다.
  // obsidianPath 는 wiki 기능 제거(2026-08-07) 이후 더 이상 기록되지 않는 legacy 필드다.
  // 기존 데이터 보존을 위해 update 시에도 값을 그대로 이월한다 (덮어쓰기/삭제 금지).
  const mergedPayload: MemoryPayload = {
    ...existingPayload,
    content: mergedContent,
    title: args.title !== undefined ? args.title : (existingPayload.title as string | undefined),
    tags: args.tags ?? (existingPayload.tags as string[]),
    category: args.category ?? (existingPayload.category as MemoryPayload["category"]),
    priority: args.priority ?? (existingPayload.priority as MemoryPayload["priority"]),
    source: args.source !== undefined ? args.source : (existingPayload.source as string | undefined),
    status: mergedStatus,
    ttl: mergedTtl,
    expiresAt: mergedExpiresAt,
    pinned: args.pinned ?? (existingPayload.pinned as boolean | undefined),
    parentId: args.parentId !== undefined ? args.parentId : (existingPayload.parentId as string | undefined),
    relatedIds: args.relatedIds !== undefined ? args.relatedIds : (existingPayload.relatedIds as string[] | undefined),
    obsidianPath: existingPayload.obsidianPath as string | undefined,
    createdAt: existingPayload.createdAt as string,
    updatedAt: now,
    store: (existingPayload.store as MemoryPayload["store"]) || "general",
    embed_provider: existingPayload.embed_provider as string | undefined,
    embed_model: existingPayload.embed_model as string | undefined,
    embed_dim: existingPayload.embed_dim as number | undefined,
    embed_at: existingPayload.embed_at as string | undefined,
    embed_schema_version: existingPayload.embed_schema_version as number | undefined,
    embed_document_prefix_hash: existingPayload.embed_document_prefix_hash as string | undefined,
    embed_query_prefix_hash: existingPayload.embed_query_prefix_hash as string | undefined,
    embed_normalization: existingPayload.embed_normalization as string | undefined,
    embed_status: existingPayload.embed_status as MemoryPayload["embed_status"],
  };

  // daemon 가동 여부에 따라 reembed 분기 결정
  const reembedUseQueue = needsReembed && config.asyncSync.enabled && (await isDaemonAlive());

  if (reembedUseQueue || !needsReembed) {
    const payloadPatch: Record<string, unknown> = { updatedAt: now };
    const editableFields = ["title", "tags", "category", "priority", "source", "status", "pinned", "parentId", "relatedIds"] as const;
    for (const key of editableFields) {
      if (args[key] !== undefined) payloadPatch[key] = mergedPayload[key];
    }
    if (args.content !== undefined || args.appendContent !== undefined) payloadPatch.content = mergedContent;
    if (args.ttl !== undefined || args.status === "published") {
      payloadPatch.ttl = mergedTtl;
      payloadPatch.expiresAt = mergedExpiresAt;
    }
    if (reembedUseQueue) {
      const metadata = buildEmbeddingMetadata("pending");
      Object.assign(mergedPayload, metadata);
      Object.assign(payloadPatch, metadata);
    }
    const removedKeys = Object.keys(payloadPatch).filter((key) => payloadPatch[key] === undefined);
    tmark("memoryUpdate:before-mergeMemoryPayload");
    await mergeMemoryPayload(args.id, payloadPatch, removedKeys);
    tmark("memoryUpdate:after-mergeMemoryPayload");
  } else {
    const textToEmbed = mergedPayload.title
      ? `${mergedPayload.title}\n\n${mergedPayload.content}`
      : mergedPayload.content;
    tmark("memoryUpdate:before-generateEmbedding");
    const vector = await generateEmbedding(textToEmbed, "document");
    Object.assign(mergedPayload, buildEmbeddingMetadata("synced"));
    tmark("memoryUpdate:after-generateEmbedding");
    tmark("memoryUpdate:before-upsertMemory");
    if (!await replaceMemoryIfUnchanged(args.id, vector, mergedPayload, existingPayload)) {
      return errorResponse(`수정하는 동안 메모리가 변경되거나 삭제되었습니다 (ID: ${args.id}). 최신 내용을 확인하세요.`);
    }
    tmark("memoryUpdate:after-upsertMemory");
  }

  let updSyncStatus: SyncStatus = "skipped";
  let updReembedStatus: SyncStatus = "skipped";
  let updWarning: string | undefined;
  tmark("memoryUpdate:before-syncDecision");
  if (reembedUseQueue) {
    const textToEmbed = mergedPayload.title
      ? `${mergedPayload.title}\n\n${mergedPayload.content}`
      : mergedPayload.content;
    let reembedJobId: string | undefined;
    try {
      reembedJobId = await jobQueue.enqueue({
        kind: "reembed",
        memoryId: args.id,
        store: "general",
        payload: {
          memoryId: args.id,
          store: "general",
          text: textToEmbed,
        },
      });
      updReembedStatus = updSyncStatus = "pending";
    } catch (err) {
      warn(`[memoryUpdate] reembed 등록 실패, 인라인 임베딩 시도: ${err}`);
      let source: Record<string, unknown> = { ...mergedPayload };
      try {
        const current = (await getMemoryById(args.id, false, true))?.payload;
        if (current?.embed_revision !== mergedPayload.embed_revision || typeof current?.content !== "string") {
          return errorResponse(`임베딩 전에 메모리가 변경되었습니다 (ID: ${args.id}). 최신 내용을 확인하세요.`);
        }
        source = current;
        const text = typeof current.title === "string" && current.title
          ? `${current.title}\n\n${current.content}`
          : current.content;
        const vector = await generateEmbedding(text, "document");
        if (!await commitMemoryEmbedding(args.id, vector, source)) {
          return errorResponse(`임베딩 전에 메모리가 변경되었습니다 (ID: ${args.id}). 최신 내용을 확인하세요.`);
        }
        updReembedStatus = updSyncStatus = "synced";
      } catch (fallbackErr) {
        warn(`[memoryUpdate] 인라인 임베딩 실패: ${fallbackErr}`);
        try {
          await recordMemoryEmbeddingFailure(args.id, source);
        } catch (markErr) {
          warn(`[memoryUpdate] 임베딩 실패 상태 기록 실패: ${markErr}`);
        }
        return errorResponse(
          `내용은 수정됐으나 검색용 임베딩에 실패했습니다 (ID: ${args.id}). 서비스 복구 후 이 ID에 전체 본문을 다시 update 하세요.`,
        );
      }
    }

    if (args.waitSync && reembedJobId) {
      try {
        updReembedStatus = updSyncStatus = await jobQueue.waitForJobOutcome(reembedJobId, getWaitSyncTimeoutMs());
        if (updSyncStatus === "timeout") updWarning = "waitSync timeout";
        if (updSyncStatus === "failed") updWarning = "임베딩 재시도에 실패했습니다. 큐의 실패 작업을 확인하세요.";
      } catch (err) {
        warn(`[memoryUpdate] reembed 완료 확인 실패: ${err}`);
        updWarning = "임베딩 작업이 등록되었습니다. 완료 여부는 큐 상태에서 확인하세요.";
      }
    }
  }

  if (args.compact) {
    return jsonResponse({ success: true, id: args.id, syncStatus: updSyncStatus, reembedStatus: updReembedStatus, ...(updWarning ? { warning: updWarning } : {}) });
  }

  // 변경된 필드 목록 수집
  const updatedFields: string[] = [];
  if (args.content !== undefined) updatedFields.push("content");
  if (args.appendContent !== undefined) updatedFields.push("content"); // appendContent 도 content 변경
  if (args.title !== undefined) updatedFields.push("title");
  if (args.tags !== undefined) updatedFields.push("tags");
  if (args.category !== undefined) updatedFields.push("category");
  if (args.priority !== undefined) updatedFields.push("priority");
  if (args.source !== undefined) updatedFields.push("source");
  if (args.status !== undefined) updatedFields.push("status");
  if (args.ttl !== undefined) updatedFields.push("ttl");
  if (args.pinned !== undefined) updatedFields.push("pinned");
  if (args.parentId !== undefined) updatedFields.push("parentId");
  if (args.relatedIds !== undefined) updatedFields.push("relatedIds");

  return jsonResponse({
    success: true,
    id: args.id,
    message: `메모리가 수정되었습니다 (ID: ${args.id})`,
    updatedFields,
    syncStatus: updSyncStatus,
    reembedStatus: updReembedStatus,
    ...(updWarning ? { warning: updWarning } : {}),
  } as Record<string, unknown>);
}
