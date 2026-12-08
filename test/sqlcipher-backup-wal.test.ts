/**
 * D5 — SQLCipher 백업은 WAL 에만 있는 커밋까지 담고, 같은 키로 검증된 뒤에만 성공으로 센다.
 *
 * 결함: backupSqlcipher(NAS)·localBackupSqlcipher(안전백업)가 main DB 파일만 cp 해,
 * 체크포인트되지 않은 WAL 커밋이 모든 백업에서 빠졌다(B0 실측: 모든 백업이 09-01 main 파일, 커밋 7건은 WAL 에만 존재).
 * 검증 없이 복사 성공만으로 "오류 0건" 이 기록됐다.
 *
 * 검증 (테스트 전용 난수 키 · 임시 디렉터리 — 실제 DB·키와 무관):
 *   - 전제: 방금 저장한 시크릿은 WAL 에만 있어 main 파일 사본에는 없다
 *   - localBackupSqlcipher / backupSqlcipher(NAS) 결과를 같은 키로 열면 모든 행 + integrity ok, 권한 0600, 평문 없음
 *   - verifySqlcipherBackup 은 잘린 파일·다른 키로 암호화된 파일을 거부한다
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-sqlcipher-wal-"));
const dbPath = path.join(tmpRoot, "data", "secrets.db");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const SECRET_COUNT = 7;
const SECRET_MARKER = "b1-wal-secret-value-";

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let safety: typeof import("../src/services/safetyService.js");
let backup: typeof import("../src/services/backupService.js");

/**
 * 백업 파일을 테스트 키로 열어 무결성 결과와 secrets 행 수를 읽는다.
 *
 * @param filePath - 검사할 백업 파일
 */
function readBackup(filePath: string): { integrity: unknown; rows: number } {
  const conn = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    conn.pragma(`key = "x'${testKey}'"`);
    const integrity = conn.pragma("integrity_check", { simple: true });
    const rows = (conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt;
    return { integrity, rows };
  } finally {
    conn.close();
  }
}

/** 백업 파일이 암호화돼 있고(평문 헤더·시크릿 값 없음) 권한이 0600 인지 확인한다 */
function assertEncryptedPrivate(filePath: string): void {
  const bytes = readFileSync(filePath);
  assert.equal(bytes.subarray(0, 15).toString("latin1") === "SQLite format 3", false, "평문 SQLite 헤더면 안 된다");
  assert.equal(bytes.includes(SECRET_MARKER), false, "시크릿 평문이 파일에 있으면 안 된다");
  assert.equal(statSync(filePath).mode & 0o777, 0o600, "시크릿 백업 권한은 0600");
}

before(async () => {
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = path.join(tmpRoot, "safety-backups");
  process.env.NAS_BACKUP_PATH = path.join(tmpRoot, "nas");
  sqlcipher = await import("../src/services/sqlcipherService.js");
  safety = await import("../src/services/safetyService.js");
  backup = await import("../src/services/backupService.js");
  await sqlcipher.initSqlcipher();
  for (let i = 0; i < SECRET_COUNT; i += 1) {
    sqlcipher.saveSecret({ name: `b1-wal-${i}`, value: `${SECRET_MARKER}${i}`, secretType: "token" });
  }
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("전제: 저장 직후 커밋은 WAL 에만 있어 main 파일 사본으로는 보이지 않는다", () => {
  assert.ok(statSync(`${dbPath}-wal`).size > 0);
  const rawCopy = path.join(tmpRoot, "raw-main-copy.db");
  copyFileSync(dbPath, rawCopy);
  let rows = -1;
  try {
    rows = readBackup(rawCopy).rows;
  } catch {
    rows = -1; /* 스키마까지 WAL 에만 있으면 조회 자체가 실패 */
  }
  assert.notEqual(rows, SECRET_COUNT);
});

test("안전백업(localBackupSqlcipher)은 WAL 커밋까지 담은 검증된 암호화 사본이다", async () => {
  const backupPath = await safety.localBackupSqlcipher("b1-wal-test");
  const { integrity, rows } = readBackup(backupPath);
  assert.equal(integrity, "ok");
  assert.equal(rows, SECRET_COUNT, "WAL 에만 있던 커밋이 안전백업에 있어야 한다");
  assertEncryptedPrivate(backupPath);
});

test("NAS 백업(backupSqlcipher)도 WAL 커밋까지 담은 검증된 암호화 사본이다", async () => {
  const result = await backup.backupSqlcipher();
  const { integrity, rows } = readBackup(result.backupPath);
  assert.equal(integrity, "ok");
  assert.equal(rows, SECRET_COUNT, "WAL 에만 있던 커밋이 NAS 백업에 있어야 한다");
  assert.equal(result.size, statSync(result.backupPath).size);
  assertEncryptedPrivate(result.backupPath);
});

test("verifySqlcipherBackup 은 잘린 파일과 다른 키 파일을 거부하고 정상 사본은 행 수를 돌려준다", async () => {
  const good = await safety.localBackupSqlcipher("b1-verify-base");
  assert.equal(sqlcipher.verifySqlcipherBackup(good).rowCount, SECRET_COUNT);

  const truncated = path.join(tmpRoot, "truncated.db");
  copyFileSync(good, truncated);
  truncateSync(truncated, 4096);
  assert.throws(() => sqlcipher.verifySqlcipherBackup(truncated), /SQLCipher 백업 검증 실패/);

  const otherKeyPath = path.join(tmpRoot, "other-key.db");
  const other = new Database(otherKeyPath);
  other.pragma(`key = "x'${randomBytes(32).toString("hex")}'"`);
  other.exec("CREATE TABLE secrets (id TEXT PRIMARY KEY)");
  other.close();
  assert.throws(() => sqlcipher.verifySqlcipherBackup(otherKeyPath), /SQLCipher 백업 검증 실패/);
});
