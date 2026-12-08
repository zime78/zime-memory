/**
 * memory_delete 도구
 * ID로 메모리를 삭제한다.
 */

import { z } from "zod";
import { deleteByStore } from "../services/storeRouter.js";
import { localBackupSqlcipher } from "../services/safetyService.js";
import { isSqlcipherReady } from "../services/sqlcipherService.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { ensureSqlcipherReady } from "../services/lazyInit.js";
import { deleteJiraMem } from "../services/jiraMemService.js";
import { StoreMismatchError } from "../utils/storeGuard.js";

/** memory_delete 도구의 입력 스키마 */
export const memoryDeleteSchema = z.object({
  /**
   * 대상 스토어 (기본: general).
   * "jira" 는 가상 store — 운영 memories collection 이 아니라 jira-mem-api(jira_issues)로
   * federated soft-delete(deletedAt 마킹) 하기 위한 명시적 지정자.
   */
  store: z.enum(["general", "images", "files", "secrets", "jira"]).default("general"),
  /** 삭제할 메모리의 UUID */
  id: z.guid("유효한 UUID 형식이어야 합니다"),
});

export type MemoryDeleteInput = z.infer<typeof memoryDeleteSchema>;

/**
 * 지정된 ID의 메모리를 Qdrant에서 삭제한다.
 *
 * @param args - 삭제할 메모리 ID
 * @returns MCP 응답 형식의 삭제 확인
 */
export async function memoryDelete(args: MemoryDeleteInput) {
  // ─── jira store (federated soft-delete) ───
  // ⚠️ 운영 memories collection 을 절대 건드리지 않는다. jira 아이템은 jira-mem-api(jira_issues)에만
  //    존재한다. jira-mem-api memory_delete 는 soft-delete(deletedAt 마킹)이다.
  if (args.store === "jira") {
    try {
      const jiraResult = await deleteJiraMem(args.id);
      if (!jiraResult.success) {
        return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
      }
      return jsonResponse({
        success: true,
        id: args.id,
        store: "jira",
        message: `메모리가 삭제되었습니다 (ID: ${args.id})`,
      });
    } catch (err) {
      // federated 삭제 실패는 사용자에게 노출 — 무음 삼킴 금지.
      return errorResponse(`jira-mem 삭제 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // secrets store lazy-init — CLI 단발 호출에서는 daemon bootstrap init 이 없음
  if (args.store === "secrets" && !isSqlcipherReady()) {
    try {
      await ensureSqlcipherReady();
    } catch {
      /* init 실패 시 아래 deleteByStore 에서 에러 처리 */
    }
  }

  // secrets 삭제 전 로컬 백업
  if (args.store === "secrets" && isSqlcipherReady()) {
    try {
      await localBackupSqlcipher("pre-delete-secret");
    } catch { /* 백업 실패해도 삭제는 진행 */ }
  }

  // 모든 store를 storeRouter.deleteByStore로 위임 (Qdrant + Typesense 동기화 포함)
  let ok: boolean;
  try {
    ok = await deleteByStore(args.store, args.id);
  } catch (err) {
    /* D8: store 불일치는 클라이언트 입력 문제 — get·restore·hard-purge 처럼 errorResponse(exit 1)로 돌려준다
     * (그대로 던지면 API 가 HTTP 500 handler_threw 로 낸다). 그 밖의 오류는 기존대로 던진다. */
    if (err instanceof StoreMismatchError) return errorResponse(err.message);
    throw err;
  }
  if (!ok) {
    return errorResponse(`메모리를 찾을 수 없습니다 (ID: ${args.id})`);
  }

  return jsonResponse({
    success: true,
    id: args.id,
    message: `메모리가 삭제되었습니다 (ID: ${args.id})`,
  });
}
