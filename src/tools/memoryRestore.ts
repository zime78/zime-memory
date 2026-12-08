/**
 * memory_restore 도구
 * soft-delete 복원, 백업 목록 조회, SQLCipher 백업 복원을 수행한다.
 */

import { z } from "zod";
import path from "path";
import { restoreSqlcipherFromFile } from "../services/sqlcipherRestore.js";
import {
  restoreSecret,
  listDeletedSecrets,
  isSqlcipherReady,
  /* restore-sqlcipher 의 연결 닫기·재초기화는 복원 세션(sqlcipherRestore.ts)이 맡는다 (G7) */
  initSqlcipher,
} from "../services/sqlcipherService.js";
import { getMemoryById, restoreMemory, type FilterOptions } from "../services/qdrantService.js";
import {
  listLocalBackups,
  /* 복원 전 안전백업은 복원 세션이 배타 잠금 안에서 만든다 (G7·RF6) */
} from "../services/safetyService.js";
import { config } from "../config.js";
import { info } from "../utils/logger.js";
import { jsonResponse, errorResponse } from "../utils/response.js";
import { assertPathInside } from "../utils/pathGuard.js";
import { assertStoreMatches } from "../utils/storeGuard.js";

/** memory_restore 도구의 입력 스키마 */
export const memoryRestoreSchema = z.object({
  /** 복원 액션 */
  action: z.enum([
    "list-deleted",
    "restore-item",
    "list-backups",
    "restore-sqlcipher",
  ]),
  /** 대상 스토어 (기본: general) */
  store: z.enum(["general", "images", "files", "secrets"]).default("general"),
  /** 복원할 항목 ID (action: restore-item 시 필수) */
  id: z.guid().optional(),
  /** 복원할 백업 파일명 (action: restore-sqlcipher 시 필수) */
  backupFile: z.string().optional(),
  /** 확인 문구 (action: restore-sqlcipher 시 "RESTORE" 필수) */
  confirm: z.string().optional(),
});

export type MemoryRestoreInput = z.infer<typeof memoryRestoreSchema>;

/**
 * 복원 작업을 수행한다.
 */
export async function memoryRestore(args: MemoryRestoreInput) {
  switch (args.action) {
    /* soft-delete된 항목 목록 */
    case "list-deleted": {
      if (args.store === "secrets") {
        /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
        if (!isSqlcipherReady()) {
          try {
            await initSqlcipher();
          } catch {
            return errorResponse("SQLCipher가 초기화되지 않았습니다.");
          }
        }
        const deleted = listDeletedSecrets();
        return jsonResponse({
          success: true,
          store: "secrets",
          deletedCount: deleted.length,
          items: deleted.map((s) => ({
            id: s.id,
            name: s.name,
            secretType: s.secretType,
            service: s.service,
            deletedAt: s.deletedAt,
          })),
        });
      }

      /* general/images/files — Qdrant soft-delete 항목 조회 (싱글턴 클라이언트 재사용)
       * P2-13: 단일 페이지(200) 조회 후 클라이언트 측 필터링은 휴지통 거짓 음성을 만들었다.
       * 서버사이드 onlyDeleted 필터(must_not is_empty deletedAt) + next_page_offset
       * 페이지네이션으로 휴지통 항목을 전량 수집한다. */
      const { scrollMemories } = await import("../services/qdrantService.js");
      const filterOpts: FilterOptions & { onlyDeleted?: boolean } = { onlyDeleted: true };
      if (args.store !== "general") filterOpts.store = args.store;
      const deletedPoints: Array<{
        id: string | number;
        payload: Record<string, unknown> | null | undefined;
      }> = [];
      let scrollOffset: string | number | undefined = undefined;
      /* nextOffset이 소진될 때까지 반복 조회 — 포인트 수가 늘어도 누락 없음 */
      for (;;) {
        const page = await scrollMemories(filterOpts, 200, scrollOffset);
        deletedPoints.push(...page.points);
        if (page.nextOffset === null || page.nextOffset === undefined) break;
        scrollOffset = page.nextOffset;
      }

      return jsonResponse({
        success: true,
        store: args.store,
        deletedCount: deletedPoints.length,
        items: deletedPoints.map((p) => {
          const payload = p.payload as Record<string, unknown> | null;
          return {
            id: p.id,
            title: (payload?.title as string) || "",
            category: (payload?.category as string) || "",
            deletedAt: (payload?.deletedAt as string) || "",
          };
        }),
      });
    }

    /* 단일 항목 복원 */
    case "restore-item": {
      if (!args.id) {
        return errorResponse("복원할 항목의 id가 필요합니다.");
      }

      if (args.store === "secrets") {
        /* CLI 단발 호출에서는 daemon bootstrap init 이 없으므로 lazy-init — memorySave 와 동일 패턴 */
        if (!isSqlcipherReady()) {
          try {
            await initSqlcipher();
          } catch {
            return errorResponse("SQLCipher가 초기화되지 않았습니다.");
          }
        }
        const ok = restoreSecret(args.id);
        return jsonResponse({
          success: ok,
          id: args.id,
          message: ok
            ? `시크릿이 복원되었습니다 (ID: ${args.id})`
            : `복원할 시크릿을 찾을 수 없습니다 (ID: ${args.id})`,
        });
      }

      /* general/images/files — Qdrant 복원 */
      const existing = await getMemoryById(args.id, false, true);
      if (!existing) {
        return errorResponse(`복원할 메모리를 찾을 수 없습니다 (ID: ${args.id})`);
      }
      const payload = existing.payload as Record<string, unknown> | null | undefined;
      try {
        assertStoreMatches(payload, args.store);
      } catch (err) {
        return errorResponse(err instanceof Error ? err.message : String(err));
      }
      if (!payload?.deletedAt) {
        return jsonResponse({
          success: true,
          id: args.id,
          restored: false,
          status: "already-active",
          message: `메모리가 이미 활성 상태입니다 (ID: ${args.id})`,
        });
      }
      await restoreMemory(args.id);
      return jsonResponse({
        success: true,
        id: args.id,
        restored: true,
        status: "restored",
        message: `메모리가 복원되었습니다 (ID: ${args.id})`,
      });
    }

    /* 사용 가능한 백업 목록 */
    case "list-backups": {
      const localBackups = await listLocalBackups();

      /* Qdrant 스냅샷 목록 */
      let qdrantSnapshots: any[] = [];
      try {
        const { listSnapshots } = await import("../services/backupService.js");
        qdrantSnapshots = await listSnapshots();
      } catch {
        /* 스냅샷 조회 실패 무시 */
      }

      return jsonResponse({
        success: true,
        localBackups: localBackups.map((b) => ({
          filename: b.filename,
          size: b.size,
          createdAt: b.createdAt,
        })),
        qdrantSnapshots: qdrantSnapshots.map((s: any) => ({
          name: s.name,
          size: s.size,
          creationTime: s.creation_time,
        })),
      });
    }

    /* SQLCipher 백업 파일에서 복원 */
    case "restore-sqlcipher": {
      if (!args.backupFile) {
        return errorResponse("복원할 백업 파일명(backupFile)이 필요합니다.");
      }
      if (args.confirm !== "RESTORE") {
        return jsonResponse({
          success: false,
          message: `DB 복원은 현재 데이터를 덮어씁니다. confirm: "RESTORE"를 포함하여 다시 호출하세요.`,
          backupFile: args.backupFile,
        });
      }

      /* 경로 순회 공격 방지: 파일명만 추출하여 safety-backups 디렉토리 내로 제한 */
      const safeName = path.basename(args.backupFile);
      const backupDir = config.backup.safetyBackupDir;
      const backupPath = path.join(backupDir, safeName);
      const resolved = path.resolve(backupPath);
      try {
        assertPathInside(backupDir, resolved, "backup file");
      } catch {
        return errorResponse("유효하지 않은 백업 파일명입니다.");
      }
      const { existsSync } = await import("fs");
      if (!existsSync(backupPath)) {
        return errorResponse(`백업 파일을 찾을 수 없습니다: ${safeName}`);
      }

      /* G7·RF5·RF6: host 복원 가드(OD1 — 이 DB 를 마운트한 api·worker 컨테이너 실행 중이면 거부) → 원본 검증 → 현재 DB
       * 읽기 전용 검사 → 배타 잠금(다른 연결이 있으면 거부) → 복원 전 검증 스냅샷
       * (콜드·웜 무관, 못 만들면 중단) → WAL 을 main 에 합치고 옛 main 보존 → 원자 교체 → 사후 검증(실패 시 되돌림).
       * 예전 코드는 main 만 copyFile 로 덮어써 옛 -wal·-shm 이 남았고, 다음 open 이 stale WAL 을 재생해 DB 가 손상됐다.
       * 실패하면 현재 DB 를 바꾸지 않은 채(사후 검증 실패는 이전 DB 로 되돌린 뒤) 오류를 돌려준다. */
      try {
        const result = await restoreSqlcipherFromFile(resolved);
        info(`[RESTORE] SQLCipher DB 복원됨: ${backupPath} → ${config.sqlcipher.dbPath} (${result.rowCount}행)`);
        return jsonResponse({
          success: true,
          message: `SQLCipher DB가 ${args.backupFile}에서 복원되었습니다.`,
          backupFile: args.backupFile,
          restoredRows: result.rowCount,
          preRestoreBackup: result.preRestoreBackup,
          previousDbFile: result.previousDbPath ? path.basename(result.previousDbPath) : null,
          /* 현재 DB 가 없던 복원(DR)에서 옆에 남은 고아 -wal·-shm·-journal 을 옮긴 파일명 — 운영자가 보관·정리를 판단한다 */
          orphanSidecarFiles: result.orphanSidecars.map((p) => path.basename(p)),
        });
      } catch (err) {
        return errorResponse(`SQLCipher 복원 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}
