#!/usr/bin/env node

import "../env.js";
import { config } from "../config.js";
import { createUnifiedBackup } from "../services/backupService.js";
import { ensureCollection, getCollectionInfo } from "../services/qdrantService.js";
import { initMinio } from "../services/minioService.js";
import {
  closeSqlcipher,
  countSecrets,
  initSqlcipher,
  isSqlcipherReady,
} from "../services/sqlcipherService.js";
import {
  localBackupSqlcipher,
  updateQdrantWatermark,
  updateSqlcipherWatermark,
} from "../services/safetyService.js";
import { info, warn, error as logError } from "../utils/logger.js";
import type { AutoBackupReason } from "../services/autoBackupRunner.js";

const RESULT_PREFIX = "AUTO_BACKUP_RESULT=";

function parseReason(value: string | undefined): AutoBackupReason {
  if (value === "auto-startup" || value === "auto-scheduled") return value;
  throw new Error(`지원하지 않는 자동 백업 사유: ${value ?? "(없음)"}`);
}

async function main(): Promise<void> {
  const reason = parseReason(process.argv[2]);
  info(`[AUTO-BACKUP-CHILD] 시작: reason=${reason}, pid=${process.pid}`);

  await ensureCollection();
  try {
    await initMinio();
  } catch (err) {
    warn(`[AUTO-BACKUP-CHILD] MinIO 초기화 실패, 나머지 백업 계속: ${err}`);
  }

  if (config.sqlcipher.encryptionKey) {
    try {
      await initSqlcipher();
    } catch (err) {
      warn(`[AUTO-BACKUP-CHILD] SQLCipher 초기화 실패, 나머지 백업 계속: ${err}`);
    }
  }

  // 로컬 SQLCipher 안전백업 실패(검증 스냅샷 integrity·키·스테이징 오류 등)는 이 단계의 오류로만 기록하고
  // Qdrant·MinIO·NAS 통합 백업은 계속한다 (RF12) — SQLCipher 단계 실패가 그 회차의 통합 백업을 멈추지 않게 한다.
  // (반대 방향 — 위 ensureCollection 등 Qdrant 준비 실패가 SQLCipher 단계까지 멈추는 것 — 은 격리하지 않았다. 후속 항목)
  const stageErrors: string[] = [];
  if (config.backup.localBackupEnabled && config.sqlcipher.encryptionKey && !isSqlcipherReady()) {
    // 키가 있는데 초기화가 실패했으면(키 불일치·손상) 안전백업을 조용히 건너뛰지 않고 결과 errors 에 남긴다 — exit 2
    stageErrors.push("SQLCipher 초기화 실패 — 로컬 안전백업 생략");
  }
  if (config.backup.localBackupEnabled && isSqlcipherReady()) {
    try {
      await localBackupSqlcipher(reason);
    } catch (err) {
      const msg = `SQLCipher 로컬 안전백업 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(`[AUTO-BACKUP-CHILD] ${msg} — 나머지 백업 계속`);
      stageErrors.push(msg);
    }
  }

  const backup = await createUnifiedBackup();
  const qdrantInfo = await getCollectionInfo();
  updateQdrantWatermark(qdrantInfo.pointsCount);
  if (isSqlcipherReady()) {
    updateSqlcipherWatermark(countSecrets().total);
  }

  const errors = [...stageErrors, ...backup.errors];
  const summary = {
    reason,
    pid: process.pid,
    qdrant: backup.qdrant ?? null,
    minio: backup.minio ?? null,
    sqlcipher: backup.sqlcipher ?? null,
    errors,
  };
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(summary)}\n`);
  if (errors.length > 0) process.exitCode = 2;
}

main()
  .catch((err) => {
    logError("[AUTO-BACKUP-CHILD] 치명적 실패:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (!isSqlcipherReady()) return;
    try {
      closeSqlcipher();
    } catch (err) {
      logError("[AUTO-BACKUP-CHILD] SQLCipher 종료 실패:", err);
    }
  });
