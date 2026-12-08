/**
 * memory_hard_purge 도구 (S6)
 *
 * 메모리 1건을 Qdrant hard-delete + MinIO 오브젝트 제거까지 일관되게 제거한다.
 * 삭제 후 되돌릴 수 없으므로 `confirm: "PURGE"` 명시 문자열이 없으면 Zod 단계에서 거부된다.
 *
 * best-effort 정책: 한 단계가 실패해도 다른 단계를 계속 진행하며 errors[]에 집계한다 — 단, 사전 store 검증 실패(불일치·조회 실패)는 삭제 전에 중단한다(C4).
 */

import { z } from "zod";

import { getMemoryById, hardDeleteMemory } from "../services/qdrantService.js";
import { deleteObject, resolveBucket } from "../services/minioService.js";
import { purgeSecret } from "../services/sqlcipherService.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { assertStoreMatches } from "../utils/storeGuard.js";
import { ensureMinioReady, ensureSqlcipherReady, MINIO_NOT_READY_MESSAGE, SQLCIPHER_NOT_READY_MESSAGE } from "../services/lazyInit.js";
import { hardPurgeJiraMem } from "../services/jiraMemService.js";

/** memory_hard_purge 입력 스키마 */
export const memoryHardPurgeSchema = z.object({
  /** 삭제할 메모리 UUID */
  id: z.guid("유효한 UUID 형식이어야 합니다"),
  /** 파기 확인 문자열 — 정확히 "PURGE"여야 실행된다 */
  confirm: z.literal("PURGE"),
  /**
   * 대상 스토어 (기본: general).
   * "jira" 는 가상 store — 운영 백엔드가 아니라 jira-mem-api(jira_issues)에서
   * federated 영구 제거하기 위한 명시적 지정자.
   */
  store: z.enum(["general", "images", "files", "secrets", "jira"]).default("general"),
  /** MinIO 오브젝트 삭제 여부 — store ∈ {images, files} 시에만 적용 (기본 true) */
  alsoDeleteMinioObject: z.boolean().default(true),
});

export type MemoryHardPurgeInput = z.infer<typeof memoryHardPurgeSchema>;

/**
 * 메모리 1건을 모든 저장소에서 영구 제거한다.
 *
 * 알고리즘:
 * 1. 사전 조회 — getMemoryById(id, false, true) (soft-delete 포함)
 *    - 없으면 not-found errorResponse (D4, secrets store는 Qdrant 부재가 정상, 후속 단계 진행). store 불일치·(secrets 외) 조회 실패는 삭제 없이 errorResponse
 * 2. Qdrant hard-delete — hardDeleteMemory(id)
 * 3. MinIO 오브젝트 삭제 (alsoDeleteMinioObject=true && store ∈ {images, files} && 2단계 Qdrant 삭제 성공)
 *    - payload.bucket/objectKey 재사용, 없으면 resolveBucket(store)로 폴백
 * 4. SQLCipher 삭제 (store="secrets") — purgeSecret(id) 영구 제거
 *
 * @param args - 입력 파라미터 (Zod 검증 완료)
 * @returns MCP 응답 (deletedFrom 세부 + errors[])
 */
export async function memoryHardPurge(args: MemoryHardPurgeInput) {
  // ─── jira store (federated 영구 제거) ───
  // ⚠️ 운영 백엔드(Qdrant/MinIO/SQLCipher)를 절대 건드리지 않는다. jira 아이템은
  //    jira-mem-api(jira_issues)에만 존재하므로 jira-mem-api memory_hard_purge 로 직접 위임한다.
  //    confirm 은 이미 zod z.literal("PURGE") 로 강제되었지만, 비가역 작업이므로 한 번 더 전달한다.
  if (args.store === "jira") {
    try {
      const jiraResult = await hardPurgeJiraMem(args.id, args.confirm);
      /* D4: jira-mem 이 success:false(대상 없음 등)를 돌려주면 delete 의 jira 경로처럼 errorResponse(exit 1)로 낸다.
       * jira-mem 의 errors·error 상세는 보존하되, 구 jira-mem 의 not-found 문구 "not found in Qdrant" 는 연결 실패(exit 3)로
       * 오분류되므로 "not found" 로 정규화한다(다른 문구는 그대로). */
      if (!jiraResult.success) {
        const detail = [...(jiraResult.errors ?? []), ...(jiraResult.error ? [jiraResult.error] : [])]
          .map((message) => message.replace(/not found in qdrant/gi, "not found"))
          .join("; ");
        return errorResponse(
          `jira-mem 영구제거 실패 — 대상이 없거나 제거하지 못했습니다 (ID: ${args.id})${detail ? `: ${detail}` : ""}`,
        );
      }
      return jsonResponse({
        success: jiraResult.success,
        id: args.id,
        store: "jira",
        deletedFrom: jiraResult.deletedFrom ?? {},
        errors: jiraResult.errors ?? [],
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      // federated 영구제거 실패는 사용자에게 노출 — 무음 삼킴 금지.
      return errorResponse(`jira-mem 영구제거 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const errors: string[] = [];
  const deletedFrom: {
    qdrant: boolean;
    minioObject: string | null;
    sqlcipher: boolean;
  } = {
    qdrant: false,
    minioObject: null,
    sqlcipher: false,
  };

  /* 1. 사전 조회 — payload에서 bucket / objectKey 추출.
   * store 가드(C4): 불일치를 errors[] 로 삼키고 삭제를 계속하면 다른 store 의 메모리를 지우고도 success 를
   * 돌려준다 — 불일치는 어떤 삭제보다 먼저 오류로 중단한다. Qdrant 가 주 저장소인 store 는 조회 자체가
   * 실패해도 store 를 검증할 수 없으므로 같은 이유로 중단한다(secrets 는 Qdrant 부재가 정상이라 계속 진행). */
  let payload: Record<string, unknown> | null = null;
  let existing: Awaited<ReturnType<typeof getMemoryById>> = null;
  try {
    existing = await getMemoryById(args.id, false, true);
  } catch (err) {
    const msg = `Qdrant getMemoryById 실패: ${(err as Error).message}`;
    if (args.store !== "secrets") {
      return errorResponse(`memory_hard_purge 중단 — store 를 검증할 수 없어 삭제하지 않았습니다: ${msg}`);
    }
    errors.push(msg);
  }
  if (existing?.payload) {
    payload = existing.payload as Record<string, unknown>;
    try {
      assertStoreMatches(payload, args.store);
    } catch (err) {
      return errorResponse(`memory_hard_purge 중단 — 삭제하지 않았습니다: ${(err as Error).message}`);
    }
  } else if (args.store !== "secrets") {
    /* secrets는 Qdrant에 없는 것이 정상. 그 외 store는 not-found로 early-return.
     * D4: get·delete·update 의 not-found 와 같은 errorResponse(exit 1)·문구로 돌려준다 — success:false 를 jsonResponse 로
     * 내면 CLI 가 exit 0 으로 끝난다. 문구에 "Qdrant" 를 넣지 않는다(연결 실패 exit 3 으로 오분류된다). */
    return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
  }

  /* 2. Qdrant hard-delete (secrets가 아닌 경우에만 시도) */
  if (args.store !== "secrets") {
    try {
      await hardDeleteMemory(args.id);
      deletedFrom.qdrant = true;
    } catch (err) {
      errors.push(`Qdrant hardDeleteMemory 실패: ${(err as Error).message}`);
    }
  }

  /* 3. MinIO 오브젝트 삭제 (images/files store만 대상).
   * Qdrant 영구 삭제가 실제로 성공했을 때만 지운다 — 실패했는데 지우면 메타데이터(휴지통·복원 가능)만 남고 바이너리가 사라져
   * restore 뒤 download 가 실패한다(D2 와 같은 결과). Qdrant 실패는 2단계 errors[] 로 이미 보고된다. */
  if (
    args.alsoDeleteMinioObject &&
    deletedFrom.qdrant &&
    (args.store === "images" || args.store === "files")
  ) {
    try {
      await ensureMinioReady();
    } catch {
      errors.push(`${MINIO_NOT_READY_MESSAGE} — 오브젝트 삭제 건너뜀`);
    }
    if (!errors.some((e) => e.includes(MINIO_NOT_READY_MESSAGE))) {
      /* payload 값 우선, 없으면 resolveBucket(store) 폴백. objectKey는 payload 필수 */
      const objectKey = payload?.objectKey as string | undefined;
      const bucket =
        (payload?.bucket as string | undefined) || resolveBucket(args.store);
      if (objectKey && bucket) {
        try {
          await deleteObject(bucket, objectKey);
          deletedFrom.minioObject = objectKey;
        } catch (err) {
          errors.push(
            `MinIO deleteObject 실패 (${bucket}/${objectKey}): ${(err as Error).message}`,
          );
        }
      } else if (args.store === "images" || args.store === "files") {
        errors.push("MinIO objectKey/bucket 정보 없음 — 삭제 건너뜀");
      }
    }
  }

  /* 4. SQLCipher 삭제 (secrets store 전용) */
  if (args.store === "secrets") {
    /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
    try {
      await ensureSqlcipherReady();
    } catch {
      errors.push(`${SQLCIPHER_NOT_READY_MESSAGE} — secrets 삭제 건너뜀`);
    }
    if (!errors.some((e) => e.includes(SQLCIPHER_NOT_READY_MESSAGE))) {
      try {
        const purged = purgeSecret(args.id);
        deletedFrom.sqlcipher = purged;
        if (!purged) {
          errors.push(`SQLCipher purgeSecret: 대상 없음 (id=${args.id})`);
        }
      } catch (err) {
        errors.push(`SQLCipher purgeSecret 실패: ${(err as Error).message}`);
      }
    }
  }

  /* 성공 판정: 최소 Qdrant hard-delete 또는 SQLCipher 삭제가 성공해야 success=true */
  const primaryOk =
    args.store === "secrets" ? deletedFrom.sqlcipher : deletedFrom.qdrant;

  if (!primaryOk && errors.length > 0) {
    return errorResponse(
      `memory_hard_purge 실패: ${errors.join("; ")}`,
    );
  }

  return jsonResponse({
    success: primaryOk,
    id: args.id,
    deletedFrom,
    errors,
    timestamp: new Date().toISOString(),
  });
}
