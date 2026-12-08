/**
 * RF17·RF13·RF18 — D5 SQLCipher 백업의 검증 단계가 실제로 백업 성패를 가르는지 고정한다.
 *
 * 공백(후보 빌드, 뮤테이션으로 확인):
 *   - M13: snapshotSqlcipherVerified 의 verifySqlcipherBackup 호출을 지워도 모든 테스트가 통과했다
 *     (VACUUM INTO 사본은 구조상 항상 일관돼 검증 실패 분기가 한 번도 실행되지 않았다).
 *   - M14: 스냅샷·목적지 크기 대조를 지워도 통과했다.
 *   - RF13: 크기 대조가 mv 뒤라, 대조에 실패한 사본이 정상 이름(secrets_*.db)으로 남아 restore 후보(listLocalBackups)에
 *     보이고 prune 개수(20)를 차지했다.
 *   - RF18: 안전백업 디렉터리가 지워진 뒤 on-demand 로 다시 만들 때 mode 가 없어 0755(umask 022)로 생겼다.
 *
 * 검증 (테스트 전용 난수 키 · 임시 디렉터리):
 *   - integrity_check 실패(스냅샷 연결에만 주입) → snapshotSqlcipherVerified throw, 안전백업·NAS 백업은 파일 없이 실패
 *   - 스냅샷 크기 불일치(스냅샷 stat 에만 주입) → 목적지·partial 을 남기지 않고 실패, 기존 백업 보존
 *   - 정상 경로는 검증된 행 수를 돌려준다
 *   - 지워진 안전백업 디렉터리는 0700 으로 다시 만든다
 *   - 복원 세션의 안전백업 보관(G7 storeSqlcipherSafetySnapshot)도 같은 rename 전 대조·copier 문구를 쓴다 (라운드 1 통일)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-sqlcipher-verify-"));
const dbPath = path.join(tmpRoot, "data", "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const nasDir = path.join(tmpRoot, "nas");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const SECRET_COUNT = 4;
/** VACUUM INTO 스테이징 디렉터리 접두사 (safetyService.withVerifiedSqlcipherSnapshot) */
const SNAPSHOT_STAGING_MARK = "zime-sqlcipher-snapshot-";

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let safety: typeof import("../src/services/safetyService.js");
let backup: typeof import("../src/services/backupService.js");

/** 백업 디렉터리의 완성 백업(.db)과 복사 잔여물(.partial-*) 이름 목록 */
function backupEntries(dir: string): { dbs: string[]; partials: string[] } {
  const names = existsSync(dir) ? readdirSync(dir) : [];
  return {
    dbs: names.filter((f) => f.endsWith(".db")).sort(),
    partials: names.filter((f) => f.includes(".partial-")),
  };
}

before(async () => {
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;
  process.env.NAS_BACKUP_PATH = nasDir;
  sqlcipher = await import("../src/services/sqlcipherService.js");
  safety = await import("../src/services/safetyService.js");
  backup = await import("../src/services/backupService.js");
  await sqlcipher.initSqlcipher();
  for (let i = 0; i < SECRET_COUNT; i += 1) {
    sqlcipher.saveSecret({ name: `rf17-${i}`, value: `rf17-value-${i}`, secretType: "token" });
  }
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("정상 경로: 검증 스냅샷은 실제 secrets 행 수를 돌려준다 (M13 — 검증 생략 시 0)", () => {
  const dest = path.join(tmpRoot, "direct", "ok.db");
  mkdirSync(path.dirname(dest), { recursive: true });
  const meta = sqlcipher.snapshotSqlcipherVerified(dest);
  assert.equal(meta.rowCount, SECRET_COUNT);
  assert.equal(meta.bytes, statSync(dest).size);
});

test("integrity_check 실패면 스냅샷·안전백업·NAS 백업이 모두 실패하고 백업 파일을 남기지 않는다 (RF17·M13)", async (t) => {
  const kept = await safety.localBackupSqlcipher("rf17-before");
  const before = { safety: backupEntries(safetyDir), nas: backupEntries(path.join(nasDir, "sqlcipher")) };

  const originalPragma = Database.prototype.pragma;
  t.mock.method(
    Database.prototype,
    "pragma",
    function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      // 라이브 DB 연결은 그대로 두고 백업 사본을 여는 연결의 integrity_check 만 손상으로 보고한다
      if (/^\s*integrity_check\b/i.test(source) && path.resolve(this.name) !== path.resolve(dbPath)) {
        return "*** in database main *** Page 2: simulated corruption";
      }
      return originalPragma.call(this, source, options);
    },
  );

  const direct = path.join(tmpRoot, "direct", "corrupt.db");
  assert.throws(() => sqlcipher.snapshotSqlcipherVerified(direct), /SQLCipher 백업 검증 실패 \(corrupt\.db\): integrity_check=/);
  await assert.rejects(safety.localBackupSqlcipher("rf17-corrupt"), /SQLCipher 백업 검증 실패/);
  await assert.rejects(backup.backupSqlcipher(), /SQLCipher 백업 검증 실패/);

  assert.deepEqual(backupEntries(safetyDir), before.safety, "검증 실패 안전백업은 파일을 남기면 안 된다");
  assert.deepEqual(backupEntries(path.join(nasDir, "sqlcipher")), before.nas, "검증 실패 NAS 백업은 파일을 남기면 안 된다");
  assert.ok(existsSync(kept), "이전 안전백업은 그대로 있어야 한다");
});

test("목적지 크기가 검증 스냅샷과 다르면 정상 이름의 백업을 남기지 않고 실패한다 — 기존 백업 보존 (RF13·M14)", async (t) => {
  const kept = await safety.localBackupSqlcipher("rf13-before");
  const keptBytes = readFileSync(kept);
  const before = { safety: backupEntries(safetyDir), nas: backupEntries(path.join(nasDir, "sqlcipher")) };
  const listedBefore = (await safety.listLocalBackups()).map((b) => b.filename).sort();

  // 검증 스냅샷의 크기 보고만 1바이트 늘려 "잘린 사본" 과 같은 불일치를 만든다 (다른 경로의 stat 은 그대로)
  const originalStatSync = fs.statSync;
  t.mock.method(fs, "statSync", (target: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stats = originalStatSync(target, options) as fs.Stats;
    if (String(target).includes(SNAPSHOT_STAGING_MARK)) stats.size += 1;
    return stats;
  });

  await assert.rejects(safety.localBackupSqlcipher("rf13-mismatch"), /size mismatch|크기 불일치/);
  await assert.rejects(backup.backupSqlcipher(), /size mismatch|크기 불일치/);

  assert.deepEqual(backupEntries(safetyDir), before.safety, "크기 불일치 사본이 정상 이름·partial 로 남으면 안 된다");
  assert.deepEqual(backupEntries(path.join(nasDir, "sqlcipher")), before.nas, "NAS 에도 불일치 사본을 남기면 안 된다");
  assert.deepEqual((await safety.listLocalBackups()).map((b) => b.filename).sort(), listedBefore, "restore 후보가 늘면 안 된다");
  assert.deepEqual(readFileSync(kept), keptBytes, "기존 안전백업 내용은 그대로여야 한다");
});

test("복원 세션의 안전백업 보관(storeSqlcipherSafetySnapshot)도 rename 전에 크기를 대조한다 — copier 문구로 실패하고 정상 이름을 남기지 않는다 (G7↔RF13 통일)", async () => {
  const snapshot = path.join(tmpRoot, "store-snapshot", "secrets.db");
  mkdirSync(path.dirname(snapshot), { recursive: true });
  const meta = sqlcipher.snapshotSqlcipherVerified(snapshot);
  const before = backupEntries(safetyDir);

  // 전송 뒤 크기가 검증 스냅샷과 다른 상황 — mv 뒤 대조·unlink 가 아니라 copier 의 rename 전 대조(expectedBytes)로 막는다
  await assert.rejects(
    safety.storeSqlcipherSafetySnapshot(snapshot, { bytes: meta.bytes + 1, rowCount: meta.rowCount }, "g7-store-mismatch"),
    /backup file size mismatch/,
  );
  assert.deepEqual(backupEntries(safetyDir), before, "불일치 사본이 정상 이름·partial 로 남으면 안 된다");

  // 대조: 크기가 맞으면 0600 으로 보관한다
  const stored = await safety.storeSqlcipherSafetySnapshot(snapshot, meta, "g7-store-ok");
  assert.ok(existsSync(stored));
  assert.equal(statSync(stored).mode & 0o777, 0o600);
});

test("지워진 안전백업 디렉터리를 on-demand 로 다시 만들 때도 0700 이다 (RF18)", async () => {
  rmSync(safetyDir, { recursive: true, force: true });
  const previousUmask = process.umask(0o022); // 환경 umask 와 무관하게 mode 인자 누락을 드러낸다
  try {
    const created = await safety.localBackupSqlcipher("rf18-mkdir");
    assert.ok(existsSync(created));
  } finally {
    process.umask(previousUmask);
  }
  assert.equal(statSync(safetyDir).mode & 0o777, 0o700, "시크릿 안전백업 디렉터리는 0700 이어야 한다");
});

test("대조: 이 파일의 주입이 없으면 같은 백업 경로가 성공한다 (주입이 실패 원인임을 보장)", async () => {
  const local = await safety.localBackupSqlcipher("rf17-control");
  const nas = await backup.backupSqlcipher();
  for (const file of [local, nas.backupPath]) {
    const conn = new Database(file, { readonly: true, fileMustExist: true });
    try {
      conn.pragma(`key = "x'${testKey}'"`);
      assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
      assert.equal((conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt, SECRET_COUNT);
    } finally {
      conn.close();
    }
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});
