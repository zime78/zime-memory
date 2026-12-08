/**
 * RF5 — 다른 프로세스가 secrets.db 를 열어 둔 상태(daemon·API·worker·다른 CLI)에서는 restore-sqlcipher 를 거부한다.
 *
 * 결함(후보 실측): restore 가 자기 프로세스 연결만 닫고 main 을 덮어써, 다른 프로세스의 WAL 연결이 옛 페이지·wal-index 로
 * 계속 읽고 쓰면서 복원이 success 와 함께 무효화되거나(보유자가 닫힐 때 옛 WAL 이 체크포인트됨) 페이지가 섞였다.
 *
 * 검증 (자식 프로세스가 연결을 유지 — IPC 로만 조작, 테스트 전용 난수 키):
 *   - rw(WAL 쓰기)·ro(읽기 전용) 보유자 모두: 복원이 오류로 끝나고, main·-wal 이 그대로이며, 보유자는 계속 읽고 쓴다.
 *     복원 전 스냅샷·옛 main 보존본·스테이징 파일도 남기지 않는다(교체를 시작하지 않았다)
 *   - 보유자가 닫힌 뒤에는 같은 복원이 성공한다
 *   - 같은 프로세스에 복원 두 건이 겹치면 두 번째는 즉시 거부한다(busy timeout 으로 이벤트 루프를 붙잡지 않는다)
 *
 * 라운드 1 보완(critic 채택):
 *   - 거부 문구는 API 경로에서도 따를 수 있어야 한다 — "API 도 멈추라" 가 아니라 worker·host daemon 정지 또는 host 절차(OD1)
 *   - 다른 복원이 배타 잠금을 쥔 동안 현재 DB 읽기 전용 검사가 busy timeout(5초)을 기다린 뒤 "손상" 으로 오진하고 파일을
 *     옮기라고 안내하던 것을 막는다 — timeout 0 + SQLITE_BUSY 분류, "끝난 뒤 재시도" 안내(X7)
 *   - 거부된 복원 뒤 웜 프로세스의 SQLCipher 싱글턴이 닫힌 채 남아 secrets 조회가 조용히 빠지던 것을 막는다(X5)
 * docker 는 가짜(컨테이너 없음) — OD1 가드는 sqlcipher-restore-host-guard.test.ts 에서 검증한다.
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import {
  installFakeDocker,
  mainWalHashes,
  makeUncleanDb,
  makeVacuumBackup,
  probeCopy,
  startHolder,
} from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-excl-"));
const dataDir = path.join(tmpRoot, "data");
const dbPath = path.join(dataDir, "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const fakeBin = path.join(tmpRoot, "bin");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const BACKUP = "secrets_manual_rf5.db";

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

before(async () => {
  installFakeDocker(fakeBin);
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.ZM_FAKE_DOCKER_PS = ""; // 실행 중 컨테이너 없음 — OD1 가드는 통과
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

for (const mode of ["rw", "ro"] as const) {
  test(`다른 프로세스가 ${mode} 연결을 열어 둔 채 restore 하면 거부하고 DB·보유자에 영향이 없다 (RF5)`, async () => {
    makeUncleanDb(dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
    makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
    const holder = await startHolder(dbPath, testKey, mode);
    try {
      if (mode === "rw") {
        const w = await holder.call({ op: "write", count: 2, prefix: "held" });
        assert.equal(w.rows, 12, "전제: 보유자의 커밋이 WAL 에 있다");
      }
      const before = mainWalHashes(dbPath);

      const r = await restore(BACKUP);
      assert.equal(r.isError, true, `다른 연결이 있으면 복원을 거부해야 한다: ${r.text}`);
      assert.match(r.text, /다른 프로세스·연결/);
      // API 경로(원격 CLI)에서도 따를 수 있는 안내 — 멈출 대상과 host 절차 (OD1, "API 도 멈추라" 가 아니다).
      // watchdog 을 남겨 두면 1분 안에 host daemon 을 다시 띄워 N5 split-brain 이 열리므로 watchdog 을 먼저 내리라고 해야 한다 (ARCH-2)
      assert.match(r.text, /watchdog → host daemon 순서로 LaunchAgent 를 bootout/);
      assert.match(r.text, /worker 컨테이너를 멈춘 뒤 다시 시도/);
      assert.match(r.text, /SQLCipher 복원 절차/);
      assert.deepEqual(mainWalHashes(dbPath), before, "거부한 복원이 main·-wal 을 바꾸면 안 된다");

      const counted = await holder.call({ op: "count" });
      assert.equal(counted.ok, true);
      assert.equal(counted.integrity, "ok");
      assert.equal(counted.rows, mode === "rw" ? 12 : 10, "보유자는 복원 전 데이터를 그대로 봐야 한다");
      if (mode === "rw") {
        const more = await holder.call({ op: "write", count: 1, prefix: "after" });
        assert.equal(more.rows, 13, "보유자는 계속 쓸 수 있어야 한다");
      }
      assert.deepEqual(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")), [], "교체를 시작하지 않았으니 복원 전 스냅샷도 없다");
      assert.deepEqual(
        readdirSync(dataDir).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")),
        [],
        "옛 main 보존본·스테이징 파일을 남기면 안 된다",
      );
    } finally {
      await holder.stop();
    }

    const again = await restore(BACKUP);
    assert.equal(again.isError, false, `보유자가 닫힌 뒤에는 복원돼야 한다: ${again.text}`);
    sqlcipher.closeSqlcipher();
    assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
  });
}

test("같은 프로세스(API)에 복원 두 건이 겹치면 두 번째는 즉시 거부하고 첫 번째는 끝까지 성공한다", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");

  const [first, second] = await Promise.all([restore(BACKUP), restore(BACKUP)]);
  const results = [first, second];
  const rejected = results.filter((r) => r.isError);
  assert.equal(rejected.length, 1, `정확히 한 건만 거부돼야 한다: ${JSON.stringify(results)}`);
  assert.match(rejected[0].text, /이미 진행 중/);
  assert.equal(results.filter((r) => !r.isError).length, 1);

  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
  assert.equal(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")).length, 1, "복원 전 스냅샷은 한 번만");
});

test("다른 복원이 배타 잠금을 쥔 동안에는 현재 DB 검사를 기다리지 않고 BUSY 로 분류해 '끝난 뒤 재시도' 로 거부한다 — 파일 이동 안내 없음 (X7)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
  const holder = await startHolder(dbPath, testKey, "rw");
  try {
    const locked = await holder.call({ op: "exclusive" });
    assert.equal(locked.ok, true, `전제: 보유자가 배타 잠금을 잡는다 ${JSON.stringify(locked)}`);
    const before = mainWalHashes(dbPath);

    const started = Date.now();
    const r = await restore(BACKUP);
    const elapsedMs = Date.now() - started;
    assert.equal(r.isError, true, r.text);
    assert.match(r.text, /진행 중인 복원이 끝난 뒤 다시 시도/);
    assert.doesNotMatch(r.text, /옮겨/, "진행 중인 복원 옆에서 파일을 옮기라고 안내하면 안 된다");
    assert.ok(elapsedMs < 3_000, `busy timeout(5초)을 기다리면 안 된다: ${elapsedMs}ms`);
    assert.deepEqual(mainWalHashes(dbPath), before, "거부한 복원이 main·-wal 을 바꾸면 안 된다");
    assert.deepEqual(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")), []);
    assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")), []);
  } finally {
    await holder.stop();
  }
});

test("거부된 복원 뒤에도 웜 프로세스의 SQLCipher 연결이 다시 준비돼 secrets 조회가 빠지지 않는다 (X5)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
  await sqlcipher.initSqlcipher();
  const saved = sqlcipher.saveSecret({ name: "x5-warm", value: "x5-value", secretType: "password" });
  assert.equal(sqlcipher.isSqlcipherReady(), true, "전제: 웜 프로세스(API 와 같은 상태)");
  const holder = await startHolder(dbPath, testKey, "rw");
  try {
    const r = await restore(BACKUP);
    assert.equal(r.isError, true, `다른 연결이 있으면 거부해야 한다: ${r.text}`);
    assert.match(r.text, /다른 프로세스·연결/);
    assert.equal(sqlcipher.isSqlcipherReady(), true, "거부 뒤 싱글턴이 닫힌 채 남으면 store all 검색·getByStore 가 secrets 를 조용히 뺀다");
    const { getByStore } = await import("../src/services/storeRouter.js");
    const found = await getByStore("secrets", saved.id);
    assert.equal(found.found, true, `거부 뒤에도 기존 시크릿이 조회돼야 한다: ${JSON.stringify(found.found)}`);
  } finally {
    await holder.stop();
  }
});
