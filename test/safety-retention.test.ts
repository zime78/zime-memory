import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, utimes, readdir, stat, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import path from "node:path";


test("SQLCipher retention은 reason 파일명이 아니라 mtime으로 최신 20개를 보존하고 새 파일을 0600으로 만든다", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "zime-safety-retention-"));
  const originalDbPath = process.env.SQLCIPHER_DB_PATH;
  const originalSafetyDir = process.env.ZIME_SAFETY_BACKUP_DIR;
  const originalKey = process.env.ZIME_ENCRYPTION_KEY;
  let closeSqlcipher: (() => void) | undefined;
  try {
    const backupDir = path.join(workDir, "safety-backups");
    await mkdir(backupDir, { recursive: true });

    for (let i = 0; i < 20; i += 1) {
      const oldPath = path.join(backupDir, `secrets_pre-delete_old-${String(i).padStart(2, "0")}.db`);
      await writeFile(oldPath, `old-${i}`);
      const oldTime = new Date(Date.UTC(2026, 0, 1, 0, 0, i));
      await utimes(oldPath, oldTime, oldTime);
    }

    // 안전백업은 열린 키 연결의 검증된 스냅샷(D5)이므로 자리표시자 파일 대신 테스트 전용 키의 실제 SQLCipher DB 를 쓴다
    process.env.SQLCIPHER_DB_PATH = path.join(workDir, "secrets.db");
    process.env.ZIME_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    process.env.ZIME_SAFETY_BACKUP_DIR = backupDir;
    const sqlcipher = await import("../src/services/sqlcipherService.js");
    closeSqlcipher = sqlcipher.closeSqlcipher;
    await sqlcipher.initSqlcipher();
    const { localBackupSqlcipher } = await import("../src/services/safetyService.js");
    const newBackupPath = await localBackupSqlcipher("auto-scheduled");

    assert.equal(existsSync(newBackupPath), true, "방금 생성한 최신 auto-scheduled 백업이 남아야 함");
    assert.equal(path.dirname(newBackupPath), backupDir, "설정한 안전백업 경로를 사용해야 함");
    assert.equal((await stat(newBackupPath)).mode & 0o777, 0o600, "시크릿 백업 권한은 0600이어야 함");

    const retained = await readdir(backupDir);
    assert.equal(retained.length, 20);
    assert.equal(retained.includes("secrets_pre-delete_old-00.db"), false, "mtime이 가장 오래된 파일을 제거해야 함");
  } finally {
    closeSqlcipher?.();
    if (originalDbPath === undefined) delete process.env.SQLCIPHER_DB_PATH;
    else process.env.SQLCIPHER_DB_PATH = originalDbPath;
    if (originalSafetyDir === undefined) delete process.env.ZIME_SAFETY_BACKUP_DIR;
    else process.env.ZIME_SAFETY_BACKUP_DIR = originalSafetyDir;
    if (originalKey === undefined) delete process.env.ZIME_ENCRYPTION_KEY;
    else process.env.ZIME_ENCRYPTION_KEY = originalKey;
    await rm(workDir, { recursive: true, force: true });
  }
});
