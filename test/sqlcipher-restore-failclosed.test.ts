/**
 * G7 — restore-sqlcipher 는 교체 전에 막을 수 있는 실패를 모두 교체 전에 막고(fail-closed), 교체 뒤 실패는 되돌린다.
 *
 * 결함(후보 실측): 콜드 프로세스는 복원 전 스냅샷을 시도조차 하지 않아 TMPDIR 0555 에서도 exit 0(G8R-2·G8L-3),
 * 키를 확인하기 전에 main 을 덮어써 틀린 키 복원이 라이브 DB 를 손상시켰다(G8L-1). 원본 검증이 없어 잘린 파일도 덮어썼다.
 *
 * 검증 (테스트 전용 난수 키 · 임시 디렉터리):
 *   - TMPDIR 쓰기 불가 / 키 불일치 / 현재 DB 가 이미 stale WAL 로 손상(owner 수용 fail-closed) / 원본 잘림·필수 열 누락:
 *     오류로 끝나고 main·-wal 해시가 그대로다. 복원 전 스냅샷·옛 main 보존본·스테이징 파일을 남기지 않는다
 *   - 원본 검증은 통과했지만 교체 뒤 초기화가 실패하면(호환 안 되는 _schema_version) 이전 DB 로 되돌리고 실패본을 따로 둔다
 *   - F2: 교체 뒤 사후 검증(운영 연결의 integrity_check·행 수 대조)이 실패해도 이전 DB 로 되돌린다 — 운영 연결(read-write,
 *     이름이 라이브 DB)의 결과만 가짜로 바꿔(prototype mock) 조건 하나하나가 테스트에 묶이게 한다
 *   - RB-L1 가드: 되돌린 이전 DB 는 원래 모드(0644)까지 그대로다 — 보존본 chmod 는 사후 검증이 끝난 뒤에만 한다
 */
import { test, before, beforeEach, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";
import {
  PROD_SCHEMA,
  installFakeDocker,
  mainWalHashes,
  makeHotJournalDb,
  makeUncleanDb,
  makeVacuumBackup,
  openKeyed,
  probeCopy,
} from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-failclosed-"));
const dataDir = path.join(tmpRoot, "data");
const dbPath = path.join(dataDir, "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const fakeBin = path.join(tmpRoot, "bin");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const BACKUP = "secrets_manual_fc.db";

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let restoreTool: typeof import("../src/tools/memoryRestore.js");

/**
 * restore-sqlcipher 를 도구 핸들러로 호출한다.
 *
 * @param backupFile - 안전백업 디렉터리 안 파일명
 */
async function restore(backupFile: string): Promise<{ isError: boolean; text: string }> {
  const resp = (await restoreTool.memoryRestore({
    action: "restore-sqlcipher",
    store: "general",
    backupFile,
    confirm: "RESTORE",
  })) as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: resp.isError === true, text: resp.content[0].text };
}

/** 교체를 시작하지 않았음을 확인한다 — 복원 전 스냅샷·옛 main 보존본·스테이징 파일 없음 */
function assertNoRestoreArtifacts(): void {
  assert.deepEqual(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")), []);
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")), []);
}

before(async () => {
  installFakeDocker(fakeBin); // 실제 Docker 대신 — 실행 중 컨테이너 없음(OD1 가드 통과)
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.ZM_FAKE_DOCKER_PS = "";
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;
  sqlcipher = await import("../src/services/sqlcipherService.js");
  restoreTool = await import("../src/tools/memoryRestore.js");
});

beforeEach(() => {
  sqlcipher.closeSqlcipher();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(safetyDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(safetyDir, { recursive: true, mode: 0o700 });
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("TMPDIR 을 쓸 수 없으면 복원 전 스냅샷을 만들 수 없으므로 현재 DB 를 건드리지 않고 실패한다 (G8R-2·G8L-3)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const roTmp = path.join(tmpRoot, "ro-tmp");
  mkdirSync(roTmp, { recursive: true });
  chmodSync(roTmp, 0o555);
  const before = mainWalHashes(dbPath);
  const savedTmp = process.env.TMPDIR;
  process.env.TMPDIR = roTmp; // os.tmpdir() 는 호출 때마다 TMPDIR 을 읽는다
  let r: { isError: boolean; text: string };
  try {
    r = await restore(BACKUP);
  } finally {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    chmodSync(roTmp, 0o755);
  }
  assert.equal(r.isError, true, `복원 전 스냅샷을 못 만들면 성공하면 안 된다: ${r.text}`);
  assert.match(r.text, /TMPDIR/);
  assert.deepEqual(mainWalHashes(dbPath), before, "현재 DB 를 바꾸면 안 된다");
  assert.equal(probeCopy(dbPath, testKey).rows, 33);
  assertNoRestoreArtifacts();
});

test("원본을 현재 키로 열 수 없으면(키 불일치) 현재 DB 를 바꾸지 않는다 (G8L-1)", async () => {
  const otherKey = randomBytes(32).toString("hex"); // 파일은 다른 키 — 이 프로세스 키가 "틀린 키"
  makeUncleanDb(dbPath, otherKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), otherKey, 5, "bk");
  const before = mainWalHashes(dbPath);

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /복원 원본 검증 실패/);
  assert.deepEqual(mainWalHashes(dbPath), before, "틀린 키 복원이 라이브 DB 를 바꾸면 안 된다");
  assert.equal(probeCopy(dbPath, otherKey).rows, 33, "원래 키로는 원래 데이터가 그대로 보여야 한다");
  assertNoRestoreArtifacts();
});

test("현재 DB 가 이미 stale WAL 로 손상돼 있으면 fail-closed — main·-wal 을 바꾸지 않는다 (owner 수용)", async () => {
  // 이전 잘못된 복원의 잔재: main 은 다른 lineage(VACUUM INTO), -wal 은 옛 lineage
  const oldDir = path.join(tmpRoot, "old-lineage");
  const oldDb = path.join(oldDir, "secrets.db");
  makeUncleanDb(oldDb, testKey, { checkpointRows: 30, walRows: 3, prefix: "old" });
  makeVacuumBackup(path.join(tmpRoot, "other-main.db"), testKey, 3, "other");
  copyFileSync(path.join(tmpRoot, "other-main.db"), dbPath);
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${oldDb}${suffix}`, `${dbPath}${suffix}`);
  rmSync(oldDir, { recursive: true, force: true });
  rmSync(path.join(tmpRoot, "other-main.db"), { force: true });
  assert.notEqual(probeCopy(dbPath, testKey).integrity, "ok", "전제: 현재 DB 가 손상돼 있다");
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const before = mainWalHashes(dbPath);

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /현재 secrets DB 를 현재 키로 검증할 수 없어/);
  assert.deepEqual(mainWalHashes(dbPath), before, "손상 DB 를 read-write 로 열어 stale 프레임을 체크포인트하면 안 된다");
  assertNoRestoreArtifacts();
});

test("복원 원본이 잘렸거나 secrets 필수 열이 없으면 교체하지 않는다", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  const truncated = path.join(safetyDir, "secrets_truncated.db");
  makeVacuumBackup(truncated, testKey, 40, "bk");
  truncateSync(truncated, 4096);
  const foreign = "secrets_foreign.db";
  makeVacuumBackup(path.join(safetyDir, foreign), testKey, 0, "x", "CREATE TABLE secrets (id TEXT PRIMARY KEY);");
  const before = mainWalHashes(dbPath);

  for (const name of ["secrets_truncated.db", foreign]) {
    const r = await restore(name);
    assert.equal(r.isError, true, `${name}: ${r.text}`);
    assert.match(r.text, /복원 원본 검증 실패/);
    assert.deepEqual(mainWalHashes(dbPath), before, `${name}: 현재 DB 를 바꾸면 안 된다`);
  }
  assertNoRestoreArtifacts();
});

test("원본 검증은 통과했지만 교체 뒤 초기화가 실패하면 이전 DB 로 되돌리고 실패본을 따로 둔다", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  // secrets 는 온전하지만 _schema_version 이 2열이라 initSqlcipher 의 INSERT OR IGNORE ... VALUES (0) 가 실패한다
  const incompatible = PROD_SCHEMA.replace(
    "CREATE TABLE _schema_version (version INTEGER PRIMARY KEY);\n  INSERT INTO _schema_version VALUES (1);",
    "CREATE TABLE _schema_version (version INTEGER PRIMARY KEY, note TEXT);\n  INSERT INTO _schema_version VALUES (1, 'x');",
  );
  assert.notEqual(incompatible, PROD_SCHEMA, "전제: 스키마 치환");
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk", incompatible);

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /이전 DB 로 되돌렸습니다/);
  sqlcipher.closeSqlcipher();
  const now = probeCopy(dbPath, testKey);
  assert.equal(now.integrity, "ok");
  assert.equal(now.rows, 33, "이전 DB(WAL 커밋 포함)가 제자리로 돌아와야 한다");
  assert.equal(readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.failed-restore-")).length, 1, "실패본을 따로 둔다");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.pre-restore-")), [], "보존본은 제자리로 돌아갔다");
  assert.equal(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")).length, 1, "복원 전 스냅샷은 남는다");
});

test("현재 DB 옆에 hot rollback journal 이 남아 있으면 fail-closed 이고, 안내가 watchdog 을 먼저 멈추고 -journal 까지 옮기라고 한다 (RC-2·ARCH-2)", async () => {
  makeHotJournalDb(dbPath, testKey, 60);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const journalHash = () => createHash("sha256").update(readFileSync(`${dbPath}-journal`)).digest("hex");
  const before = { ...mainWalHashes(dbPath), journal: journalHash() };

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /현재 secrets DB 를 현재 키로 검증할 수 없어/);
  assert.match(r.text, /secrets\.db-journal/, "hot journal 을 남기고 옮기면 DR 복원 뒤 새 main 위에 되감긴다");
  assert.match(r.text, /watchdog/, "watchdog 을 남기면 1분 안에 daemon 이 되살아난다");
  assert.deepEqual({ ...mainWalHashes(dbPath), journal: journalHash() }, before, "읽기 전용 검사는 main·journal 을 바꾸지 않는다");
  assertNoRestoreArtifacts();
});

test("되돌리기(rollbackSqlcipherRestore)는 새 main 옆의 -journal 도 실패본 쪽으로 옮겨, 되돌린 이전 DB 위에 되감기지 않게 한다 (RC-2)", () => {
  makeVacuumBackup(dbPath, testKey, 3, "new"); // 사후 검증에 실패한 새 main 자리
  const journalSource = path.join(tmpRoot, "journal-source", "secrets.db");
  makeHotJournalDb(journalSource, testKey, 10);
  copyFileSync(`${journalSource}-journal`, `${dbPath}-journal`);
  rmSync(path.dirname(journalSource), { recursive: true, force: true });
  const previous = path.join(dataDir, "secrets.db.pre-restore-rc2.db");
  makeVacuumBackup(previous, testKey, 4, "prev");
  const failed = path.join(dataDir, "secrets.db.failed-restore-rc2.db");

  sqlcipher.rollbackSqlcipherRestore(previous, failed);
  assert.equal(existsSync(`${dbPath}-journal`), false, "되돌린 이전 DB 옆에 실패본의 -journal 이 남으면 안 된다");
  assert.equal(existsSync(`${failed}-journal`), true, "-journal 은 실패본 세트로 옮긴다");
  const conn = openKeyed(dbPath, testKey); // 다음 운영 연결과 같은 read-write open
  try {
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(
      (conn.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name),
      ["prev-0", "prev-1", "prev-2", "prev-3"],
    );
  } finally {
    conn.close();
  }
});

/**
 * 사후 검증에 쓰는 운영 연결(read-write, 이름이 라이브 DB)에서만 결과를 바꾸는 mock 대상인지 본다 (F2).
 * 교체 전 현재 DB 검사·원본·스냅샷 검증은 모두 읽기 전용 연결이라 영향을 받지 않는다.
 *
 * @param conn - 연결
 */
function isOperationalConn(conn: Database.Database): boolean {
  return !conn.readonly && path.resolve(conn.name) === path.resolve(dbPath);
}

/**
 * 사후 검증이 실패한 복원이 이전 DB 를 제자리로 돌리고 실패본을 따로 뒀는지 확인한다 (F2).
 *
 * @param text - 복원 응답 본문
 * @param reason - 실패 사유 정규식
 */
function assertRolledBack(text: string, reason: RegExp): void {
  assert.match(text, /SQLCipher 복원 후 검증 실패 — 이전 DB 로 되돌렸습니다/);
  assert.match(text, reason);
  sqlcipher.closeSqlcipher();
  const now = probeCopy(dbPath, testKey);
  assert.equal(now.integrity, "ok");
  assert.equal(now.rows, 33, "이전 DB(WAL 커밋 포함)가 제자리로 돌아와야 한다");
  assert.equal(readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.failed-restore-")).length, 1, "실패본을 따로 둔다");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.pre-restore-")), [], "보존본은 제자리로 돌아갔다");
}

test("교체 뒤 사후 검증의 integrity_check 가 손상을 보고하면 이전 DB 로 되돌리고 실패본을 따로 둔다 (F2)", async (t: TestContext) => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const originalPragma = Database.prototype.pragma;
  t.mock.method(Database.prototype, "pragma", function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
    if (/^\s*integrity_check\b/i.test(source) && isOperationalConn(this)) return "*** in database main *** simulated corruption (F2)";
    return originalPragma.call(this, source, options);
  });

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  t.mock.restoreAll();
  assertRolledBack(r.text, /integrity_check=\*\*\* in database main \*\*\* simulated corruption/);
});

test("교체 뒤 사후 검증의 행 수가 원본과 다르면 이전 DB 로 되돌리고 실패본을 따로 둔다 (F2)", async (t: TestContext) => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const originalPrepare = Database.prototype.prepare;
  t.mock.method(Database.prototype, "prepare", function (this: Database.Database, sql: string) {
    const statement = originalPrepare.call(this, sql);
    if (sql === "SELECT COUNT(*) AS cnt FROM secrets" && isOperationalConn(this)) {
      const counted = statement as unknown as { get(): { cnt: number } };
      return { get: () => ({ cnt: counted.get().cnt + 1 }) } as unknown as typeof statement;
    }
    return statement;
  });

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  t.mock.restoreAll();
  assertRolledBack(r.text, /행 수 6 \(기대 5\)/);
});

test("사후 검증 실패로 되돌리면 이전 DB 의 원래 모드(0644)도 그대로 돌아온다 — 실패 경로는 권한을 바꾸지 않는다 (RB-L1 가드)", async (t: TestContext) => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  for (const suffix of ["", "-wal", "-shm"]) chmodSync(`${dbPath}${suffix}`, 0o644); // umask 022 운영 DB 와 같은 모드
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  const originalPragma = Database.prototype.pragma;
  t.mock.method(Database.prototype, "pragma", function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
    if (/^\s*integrity_check\b/i.test(source) && isOperationalConn(this)) return "*** in database main *** simulated corruption (RB-L1)";
    return originalPragma.call(this, source, options);
  });

  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  t.mock.restoreAll();
  assertRolledBack(r.text, /simulated corruption \(RB-L1\)/);
  assert.equal(statSync(dbPath).mode & 0o777, 0o644, "되돌린 이전 DB 는 교체 전과 같은 inode·모드여야 한다 — 보존본 chmod 를 교체 직후에 하면 여기서 0600 이 된다");
  const failed = readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.failed-restore-"));
  assert.ok(failed.length >= 1, readdirSync(dataDir).join(", "));
  for (const name of failed) assert.equal(statSync(path.join(dataDir, name)).mode & 0o777, 0o600, `실패본(복원 원본 사본)은 0600: ${name}`);
});
