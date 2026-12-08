/**
 * D5 보강 — SQLCipher 연결이 없는 프로세스의 백업은 read-write 연결을 새로 열지 않는다.
 *
 * 배경(실측): read-write 연결은 자신이 마지막 연결이라고 판단하면 닫을 때 checkpoint 후 -wal 을 지운다.
 * host daemon 과 컨테이너가 Docker VM 경계를 넘어 같은 secrets.db 를 여는 구조(N5)에서는 상대편 잠금이 안 보일 수
 * 있어, 백업 한 번을 위해 여는 read-write 연결이 운영 WAL 을 지울 위험이 있다. 읽기 전용 연결은 main·WAL 을 쓰지 않는다.
 *
 * 검증 (단독 연결 시나리오 — WAL 에만 커밋이 있는 파일 세트를 복사해 이 프로세스만 연다):
 *   - backupSqlcipher(NAS)·localBackupSqlcipher(안전백업)가 WAL 커밋까지 담은 검증 사본을 만든다
 *   - 백업 뒤에도 isSqlcipherReady() 는 false (read-write 연결을 열지 않았다)
 *   - 라이브 main 파일 해시·WAL 이 백업 전과 같다
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-sqlcipher-readonly-"));
const dbPath = path.join(tmpRoot, "data", "secrets.db");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const SECRET_COUNT = 5;

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let safety: typeof import("../src/services/safetyService.js");
let backup: typeof import("../src/services/backupService.js");

/** 파일 SHA-256 (라이브 DB 가 변하지 않았는지 비교용) */
function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * 백업 파일을 테스트 키로 열어 secrets 행 수를 읽는다 (integrity_check 통과 확인 포함).
 *
 * @param filePath - 검사할 백업 파일
 */
function backupRows(filePath: string): number {
  const conn = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    conn.pragma(`key = "x'${testKey}'"`);
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    return (conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt;
  } finally {
    conn.close();
  }
}

before(async () => {
  // 원본에 WAL 전용 커밋을 만들고 writer 가 열린 상태에서 파일 세트를 복사한다 — 복사본을 여는 연결은 이 프로세스뿐
  const originDir = path.join(tmpRoot, "origin");
  mkdirSync(originDir, { recursive: true });
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const originDb = path.join(originDir, "secrets.db");
  const writer = new Database(originDb);
  try {
    writer.pragma(`key = "x'${testKey}'"`);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    // 운영 스키마(initSqlcipher)와 같은 테이블 — lazy-init 이 스키마 오류가 아닌 실제 동작으로 판정되게 한다
    writer.exec(`
      CREATE TABLE secrets (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, value TEXT NOT NULL,
        secret_type TEXT NOT NULL DEFAULT 'api-key', service TEXT, tags TEXT DEFAULT '[]', notes TEXT,
        expires_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')), deleted_at TEXT
      );
      CREATE TABLE _schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO _schema_version VALUES (0);
      UPDATE _schema_version SET version = 1;
    `);
    const insert = writer.prepare("INSERT INTO secrets (id, name, value) VALUES (?, ?, ?)");
    for (let i = 0; i < SECRET_COUNT; i += 1) insert.run(`id-${i}`, `b1-readonly-${i}`, `b1-readonly-value-${i}`);
    for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${originDb}${suffix}`, `${dbPath}${suffix}`);
  } finally {
    writer.close();
  }

  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = path.join(tmpRoot, "safety-backups");
  process.env.NAS_BACKUP_PATH = path.join(tmpRoot, "nas");
  sqlcipher = await import("../src/services/sqlcipherService.js");
  safety = await import("../src/services/safetyService.js");
  backup = await import("../src/services/backupService.js");
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("연결 없는 프로세스의 NAS·안전백업은 WAL 커밋을 담고, read-write 연결을 열지 않으며 라이브 main·WAL 을 쓰지 않는다", async () => {
  assert.equal(sqlcipher.isSqlcipherReady(), false, "전제: 이 프로세스는 SQLCipher 연결이 없다");
  const mainBefore = sha256(dbPath);
  const walBefore = statSync(`${dbPath}-wal`).size;

  const nas = await backup.backupSqlcipher();
  assert.equal(backupRows(nas.backupPath), SECRET_COUNT, "NAS 백업에 WAL 커밋이 있어야 한다");
  const local = await safety.localBackupSqlcipher("b1-readonly");
  assert.equal(backupRows(local), SECRET_COUNT, "안전백업에 WAL 커밋이 있어야 한다");

  assert.equal(sqlcipher.isSqlcipherReady(), false, "백업 때문에 read-write 연결이 열리면 안 된다");
  sqlcipher.closeSqlcipher(); // 열린 연결이 있었다면 여기서 checkpoint·WAL 삭제가 일어났을 것
  assert.equal(sha256(dbPath), mainBefore, "라이브 main 파일을 쓰면 안 된다");
  assert.ok(existsSync(`${dbPath}-wal`), "라이브 WAL 을 지우면 안 된다");
  assert.equal(statSync(`${dbPath}-wal`).size, walBefore);
});
