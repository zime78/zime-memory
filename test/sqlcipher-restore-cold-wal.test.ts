/**
 * G7·RF6 — 콜드 restore-sqlcipher 가 stale -wal 을 새 main 위에 재생하지 않고, 복원 전 검증 스냅샷을 항상 남긴다.
 *
 * 결함(후보 실측): SQLCipher 연결이 없는 프로세스(one-shot CLI·재기동 직후 API)가 restore 하면
 *   - 검증 스냅샷을 건너뛰고(isSqlcipherReady()=false) main 원본만 .pre-restore 로 복사했다(WAL 커밋 누락, RF6·M44 생존)
 *   - main 만 덮어써 옛 lineage 의 -wal·-shm 이 남았고, 다음 open 이 stale WAL 을 재생했다
 *     · 체크포인트 뒤 일부 페이지만 WAL 에 있으면 "database disk image is malformed"·"wrong # of entries in index" (G8R-1)
 *     · 커밋이 모두 WAL 에 있으면 success 를 내고도 복원이 조용히 무효(옛 상태 그대로)
 *
 * 검증 (테스트 전용 난수 키 · 임시 디렉터리 — 실제 DB·키와 무관, 도구 핸들러를 이 프로세스에서 직접 호출):
 *   - 두 stale WAL 형태 모두 복원 뒤 내용이 백업과 같고 integrity ok
 *   - 복원 전 검증 스냅샷(secrets_pre-restore_*)이 콜드에서도 생기고 WAL 전용 커밋까지 담으며(0600), list-backups 에 보이고
 *     그것으로 되돌릴 수 있다. 교체된 옛 main 도 WAL 을 합친 단독 완전 파일로 남는다
 *   - 웜(연결이 열린) 경로도 같은 결과 (비회귀)
 *   - closeSqlcipher 뒤에는 isSqlcipherReady()=false (닫힌 핸들 재사용 방지)
 *
 * 라운드 1 보완(critic 채택) — 복원된 DB 0600(MX1), OLD 형식(WAL 헤더 main 원본 복사) 원본(MX2), 현재 DB 가 없는 DR 경로
 * (고아 -wal·-shm 이동과 응답 보고, link 미지원 FS 의 rename 대체), 같은 초 복원 → 되돌리기의 안전백업 이름 충돌 거부,
 * 교체 전 스테이징·교체 뒤 디렉터리 fsync. docker 는 가짜(컨테이너 없음)라 실행 host 와 무관하다(OD1 가드는 별도 파일).
 * RB-L1 — 원래 DB 가 0644 여도 성공한 복원은 옛 main 보존본·DR 의 옮긴 고아 사이드카를 0600 으로 남기고, 그 chmod 가
 * 실패하면 복원은 성공으로 끝내고 경고만 남긴다.
 */
import { test, before, beforeEach, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  PROD_SCHEMA,
  insertSecrets,
  installFakeDocker,
  makeHotJournalDb,
  makeUncleanDb,
  makeVacuumBackup,
  openKeyed,
  probeCopy,
} from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-cold-"));
const dataDir = path.join(tmpRoot, "data");
const dbPath = path.join(dataDir, "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const fakeBin = path.join(tmpRoot, "bin");
/** 같은 초 판정을 결정적으로 만드는 고정 시각 (Date 만 가짜로 — setTimeout 등 타이머는 그대로) */
const FROZEN_NOW = Date.parse("2026-10-01T00:00:00.000Z");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const BACKUP = "secrets_manual_g7.db";

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let restoreTool: typeof import("../src/tools/memoryRestore.js");

/**
 * restore-sqlcipher 를 도구 핸들러로 호출한다.
 *
 * @param backupFile - 안전백업 디렉터리 안 파일명
 */
async function restore(backupFile: string): Promise<{ isError: boolean; body: Record<string, unknown> }> {
  const resp = (await restoreTool.memoryRestore({
    action: "restore-sqlcipher",
    store: "general",
    backupFile,
    confirm: "RESTORE",
  })) as { isError?: boolean; content: Array<{ text: string }> };
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(resp.content[0].text) as Record<string, unknown>;
  } catch {
    body = { text: resp.content[0].text };
  }
  return { isError: resp.isError === true, body };
}

/**
 * 파일을 테스트 키로 단독으로 열어(옆 -wal 없이) 이름 목록과 integrity 를 읽는다.
 *
 * @param filePath - 단독 파일
 */
function readStandalone(filePath: string): { integrity: unknown; names: string[] } {
  assert.equal(existsSync(`${filePath}-wal`), false, `${path.basename(filePath)} 옆에 -wal 이 있으면 단독 파일이 아니다`);
  const conn = openKeyed(filePath, testKey, true);
  try {
    const integrity = conn.pragma("integrity_check", { simple: true });
    const names = (conn.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    return { integrity, names };
  } finally {
    conn.close();
  }
}

/**
 * 파일 SHA-256.
 *
 * @param filePath - 대상 파일
 */
function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * 복원 경로의 파일시스템 호출 순서를 기록한다 (fd → 경로 대응 포함). 원래 동작은 그대로 부른다.
 *
 * @param t - 테스트 컨텍스트 (끝나면 mock 이 풀린다)
 * @returns 기록 목록 — { op: "fsync", path } | { op: "rename"|"link", from, to }
 */
function traceFs(t: TestContext): Array<{ op: string; path?: string; from?: string; to?: string }> {
  const events: Array<{ op: string; path?: string; from?: string; to?: string }> = [];
  const fdPaths = new Map<number, string>();
  const origOpen = fs.openSync;
  const origFsync = fs.fsyncSync;
  const origRename = fs.renameSync;
  const origLink = fs.linkSync;
  t.mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = origOpen(p, flags, mode);
    fdPaths.set(fd, path.resolve(String(p)));
    return fd;
  });
  t.mock.method(fs, "fsyncSync", (fd: number) => {
    events.push({ op: "fsync", path: fdPaths.get(fd) });
    return origFsync(fd);
  });
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    events.push({ op: "rename", from: path.resolve(String(from)), to: path.resolve(String(to)) });
    return origRename(from, to);
  });
  t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    events.push({ op: "link", from: path.resolve(String(from)), to: path.resolve(String(to)) });
    return origLink(from, to);
  });
  return events;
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

test("콜드 restore: 체크포인트 뒤 일부 페이지만 WAL 에 남은 DB 를 D5 백업으로 복원하면 백업 내용 그대로다 (G7 손상형)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  assert.ok(existsSync(`${dbPath}-wal`), "전제: 옛 lineage 의 -wal 이 남아 있다");
  assert.equal(sqlcipher.isSqlcipherReady(), false, "전제: 콜드 프로세스");

  // umask 022 에서 VACUUM INTO 결과는 0644 — 스테이징 chmod 0600 이 빠지면 드러난다 (MX1, P2-6 계약)
  const previousUmask = process.umask(0o022);
  let r: Awaited<ReturnType<typeof restore>>;
  try {
    r = await restore(BACKUP);
  } finally {
    process.umask(previousUmask);
  }
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.success, true);
  assert.equal(statSync(dbPath).mode & 0o777, 0o600, "복원된 secrets.db 는 0600 이어야 한다 (MX1)");

  sqlcipher.closeSqlcipher();
  const after = probeCopy(dbPath, testKey);
  assert.equal(after.integrity, "ok", `복원 뒤 DB 손상: ${JSON.stringify(after)}`);
  assert.deepEqual(after.names, ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"], "복원 뒤 내용은 백업과 같아야 한다");
});

test("콜드 restore: 커밋이 모두 WAL 에만 있는 DB 도 조용히 무효화되지 않고 실제로 교체된다 (G7 무효형)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 0, walRows: 7, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);

  sqlcipher.closeSqlcipher();
  const after = probeCopy(dbPath, testKey);
  assert.equal(after.integrity, "ok");
  assert.deepEqual(after.names, ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"], "success 를 내고 옛 상태가 남으면 안 된다");
});

test("복원 전 검증 스냅샷은 콜드에서도 항상 만든다 — WAL 전용 커밋 포함·0600·list-backups 노출·되돌리기 가능 (RF6·M44)", async (t) => {
  // 되돌리기는 다음 초에 한다 — 같은 초면 안전백업 이름이 겹쳐 거부된다(아래 이름 충돌 테스트)
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW });
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);
  sqlcipher.closeSqlcipher();

  const preRestore = readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_"));
  assert.equal(preRestore.length, 1, `복원 전 검증 스냅샷 1개: ${readdirSync(safetyDir).join(", ")}`);
  const prePath = path.join(safetyDir, preRestore[0]);
  assert.equal(statSync(prePath).mode & 0o777, 0o600, "시크릿 백업 권한은 0600");
  const pre = readStandalone(prePath);
  assert.equal(pre.integrity, "ok");
  assert.equal(pre.names.length, 33, "복원 전 스냅샷에 WAL 에만 있던 커밋까지 있어야 한다");
  assert.equal(pre.names.filter((n) => n.startsWith("live-wal-")).length, 3);

  const listed = (await restoreTool.memoryRestore({ action: "list-backups", store: "general" })) as { content: Array<{ text: string }> };
  const filenames = (JSON.parse(listed.content[0].text) as { localBackups: Array<{ filename: string }> }).localBackups.map((b) => b.filename);
  assert.ok(filenames.includes(preRestore[0]), "list-backups 에 복원 전 스냅샷이 보여야 한다");

  const previous = readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.pre-restore-"));
  assert.equal(previous.length, 1, `교체된 옛 main 보존: ${readdirSync(dataDir).join(", ")}`);
  const prev = readStandalone(path.join(dataDir, previous[0]));
  assert.equal(prev.integrity, "ok");
  assert.equal(prev.names.length, 33, "옛 main 은 WAL 을 합친 단독 완전 파일이어야 한다");

  t.mock.timers.tick(1_000);
  const back = await restore(preRestore[0]);
  assert.equal(back.isError, false, `되돌리기 실패: ${JSON.stringify(back.body)}`);
  sqlcipher.closeSqlcipher();
  const restored = probeCopy(dbPath, testKey);
  assert.equal(restored.integrity, "ok");
  assert.equal(restored.rows, 33, "복원 전 스냅샷으로 되돌리면 복원 전 상태(WAL 커밋 포함)가 돌아와야 한다");
});

test("웜 restore(이 프로세스가 연결을 연 상태)도 같은 결과다 — 비회귀", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 10, walRows: 0, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");
  await sqlcipher.initSqlcipher();
  sqlcipher.saveSecret({ name: "warm-wal-0", value: "v", secretType: "password" });
  sqlcipher.saveSecret({ name: "warm-wal-1", value: "v", secretType: "password" });
  assert.equal(sqlcipher.isSqlcipherReady(), true, "전제: 웜 프로세스");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);
  assert.equal(sqlcipher.isSqlcipherReady(), true, "복원 뒤 연결이 다시 준비돼야 한다");
  assert.equal(sqlcipher.countSecrets().total, 5);

  sqlcipher.closeSqlcipher();
  const preRestore = readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_"));
  assert.equal(preRestore.length, 1);
  assert.equal(readStandalone(path.join(safetyDir, preRestore[0])).names.length, 12, "웜 연결의 WAL 커밋까지 스냅샷에 있어야 한다");
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"]);
});

test("closeSqlcipher 뒤에는 isSqlcipherReady()=false — 닫힌 핸들을 준비된 연결로 돌려주지 않는다", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 3, walRows: 0, prefix: "live" });
  await sqlcipher.initSqlcipher();
  assert.equal(sqlcipher.isSqlcipherReady(), true);
  sqlcipher.closeSqlcipher();
  assert.equal(sqlcipher.isSqlcipherReady(), false, "닫은 뒤에도 true 면 lazy-init 이 건너뛰어져 닫힌 연결을 쓴다");
  assert.throws(() => sqlcipher.getDb(), /초기화되지 않았습니다/);
});

/**
 * OLD 형식 백업을 만든다 — WAL 모드 DB 를 체크포인트한 뒤 main 파일만 복사한 것(D5 이전 운영 백업 형식, 헤더가 WAL 모드).
 *
 * @param backupPath - 만들 백업 경로
 * @param rows - 행 수
 * @param prefix - 이름 접두어
 */
function makeOldFormatBackup(backupPath: string, rows: number, prefix: string): void {
  const dir = mkdtempSync(path.join(tmpdir(), "zime-g7-oldfmt-"));
  const src = path.join(dir, "secrets.db");
  const conn = openKeyed(src, testKey);
  try {
    conn.pragma("journal_mode = WAL");
    conn.exec(PROD_SCHEMA);
    insertSecrets(conn, prefix, rows);
    conn.pragma("wal_checkpoint(TRUNCATE)");
    copyFileSync(src, backupPath); // main 만 — 옛 운영 백업처럼 WAL 헤더 그대로
  } finally {
    conn.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("OLD 형식(WAL 헤더 main 원본 복사) 백업도 복원되고, 원본을 열며 생긴 -wal·-shm 을 안전백업 디렉터리에 남기지 않는다 (MX2)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 10, walRows: 2, prefix: "live" });
  const oldFormat = path.join(safetyDir, "secrets_old-format.db");
  makeOldFormatBackup(oldFormat, 6, "old");
  const oldHash = sha256(oldFormat);

  const r = await restore("secrets_old-format.db");
  assert.equal(r.isError, false, `OLD 형식 복원 실패: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.restoredRows, 6);
  assert.deepEqual(
    readdirSync(safetyDir).filter((f) => f.startsWith("secrets_old-format.db-")),
    [],
    "원본을 읽기 전용으로 열며 생긴 -wal·-shm 부산물을 안전백업 디렉터리에 남기면 안 된다",
  );
  assert.equal(sha256(oldFormat), oldHash, "복원 원본 백업은 바뀌면 안 된다");
  sqlcipher.closeSqlcipher();
  const now = probeCopy(dbPath, testKey);
  assert.equal(now.integrity, "ok");
  assert.equal(now.rows, 6);
});

test("현재 DB 가 없는 DR 복원: 남아 있던 고아 -wal·-shm 을 옮겨 응답에 알리고, 스테이징 fsync 뒤 교체·디렉터리 fsync 한다", async (t) => {
  // 수동 격리 뒤의 DR 모양 — main 은 없고 다른 lineage 의 -wal·-shm 만 남았다
  const orphanDir = mkdtempSync(path.join(tmpdir(), "zime-g7-orphan-"));
  const orphan = path.join(orphanDir, "secrets.db");
  makeUncleanDb(orphan, testKey, { checkpointRows: 5, walRows: 3, prefix: "orphan" });
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${orphan}${suffix}`, `${dbPath}${suffix}`);
  rmSync(orphanDir, { recursive: true, force: true });
  const walHash = sha256(`${dbPath}-wal`);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 4, "dr");

  const events = traceFs(t);
  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `DR 복원 실패: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.previousDbFile, null, "현재 DB 가 없었으니 보존한 옛 main 도 없다");
  assert.equal(r.body.preRestoreBackup, null, "현재 DB 가 없었으니 복원 전 스냅샷도 없다");
  const orphans = r.body.orphanSidecarFiles as string[];
  assert.ok(Array.isArray(orphans), `응답에 옮긴 고아 파일 목록이 있어야 한다: ${JSON.stringify(r.body)}`);
  assert.deepEqual(orphans.map((f) => f.replace(/^secrets\.db\.pre-restore-.+\.db(-wal|-shm)$/, "$1")).sort(), ["-shm", "-wal"]);
  for (const name of orphans) assert.ok(existsSync(path.join(dataDir, name)), `옮긴 고아 파일이 있어야 한다: ${name}`);
  assert.equal(sha256(path.join(dataDir, orphans.find((f) => f.endsWith("-wal")) ?? "")), walHash, "고아 -wal 은 내용 그대로 보관한다");

  const linkIdx = events.findIndex((e) => e.op === "link" && e.to === path.resolve(dbPath));
  assert.ok(linkIdx >= 0, `스테이징을 main 자리에 link 해야 한다: ${JSON.stringify(events)}`);
  const stagedFsync = events.findIndex((e) => e.op === "fsync" && e.path === events[linkIdx].from);
  assert.ok(stagedFsync >= 0 && stagedFsync < linkIdx, `교체 전에 스테이징을 fsync 해야 한다: ${JSON.stringify(events)}`);
  assert.ok(
    events.slice(linkIdx + 1).some((e) => e.op === "fsync" && e.path === path.resolve(dataDir)),
    `교체 뒤 디렉터리를 fsync 해야 한다: ${JSON.stringify(events)}`,
  );

  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["dr-0", "dr-1", "dr-2", "dr-3"], "고아 WAL 이 새 main 위에 재생되면 안 된다");
});

test("DR 복원: link 를 지원하지 않는 파일시스템이면 rename 으로 대체해 복원한다 (conn 분기와 같은 대체)", async (t) => {
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 2, "nolink");
  const origLink = fs.linkSync;
  let refused = 0;
  t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (path.resolve(String(to)) === path.resolve(dbPath)) {
      refused += 1;
      throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    }
    return origLink(from, to);
  });

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `link 미지원 FS 에서도 복원돼야 한다: ${JSON.stringify(r.body)}`);
  assert.equal(refused, 1, "먼저 link(EEXIST 보호)를 시도해야 한다");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".restore-")), [], "스테이징 파일을 남기면 안 된다");
  assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["nolink-0", "nolink-1"]);
});

test("같은 초에 복원 → 되돌리기를 하면 방금 보관한 복원 전 스냅샷을 덮어쓰지 않고 거부한다 — 현재 DB 무변경 (G7 critic)", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW });
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");

  const first = await restore(BACKUP);
  assert.equal(first.isError, false, `복원 실패: ${JSON.stringify(first.body)}`);
  const pre = readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_"));
  assert.equal(pre.length, 1);
  const prePath = path.join(safetyDir, pre[0]);
  const preHash = sha256(prePath);

  const back = await restore(pre[0]); // 같은(고정) 초 — 같은 이름의 복원 전 스냅샷을 또 만들려 한다
  assert.equal(back.isError, true, `이름이 겹치면 거부해야 한다: ${JSON.stringify(back.body)}`);
  assert.match(String(back.body.error), /이미 있어 덮어쓰지 않습니다/);
  assert.equal(sha256(prePath), preHash, "되돌리기 원본인 복원 전 스냅샷을 덮어쓰면 안 된다");
  assert.equal(sqlcipher.isSqlcipherReady(), true, "거부 뒤에도 웜 연결이 다시 준비돼야 한다 (X5)");
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"], "거부된 되돌리기는 현재 DB 를 바꾸면 안 된다");
  assert.equal(readdirSync(dataDir).filter((f) => f.startsWith("secrets.db.pre-restore-")).length, 1, "옛 main 보존본을 더 만들면 안 된다");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".restore-")), [], "스테이징 파일을 남기면 안 된다");

  t.mock.timers.tick(1_000); // 다음 초에는 되돌릴 수 있다
  const later = await restore(pre[0]);
  assert.equal(later.isError, false, `다음 초 되돌리기 실패: ${JSON.stringify(later.body)}`);
  sqlcipher.closeSqlcipher();
  assert.equal(probeCopy(dbPath, testKey).rows, 33);
});

test("교체 전 스테이징 파일을, 교체 뒤 디렉터리를 fsync 한다 — 현재 DB 가 있는 경로 (G7 critic, 정전 대비)", async (t) => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 10, walRows: 2, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
  const events = traceFs(t);

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);
  const swapIdx = events.findIndex((e) => e.op === "rename" && e.to === path.resolve(dbPath) && String(e.from).includes(".secrets.db.restore-"));
  assert.ok(swapIdx >= 0, `스테이징을 main 자리로 rename 해야 한다: ${JSON.stringify(events)}`);
  const stagedFsync = events.findIndex((e) => e.op === "fsync" && e.path === events[swapIdx].from);
  assert.ok(stagedFsync >= 0 && stagedFsync < swapIdx, `rename 전에 스테이징을 fsync 해야 한다: ${JSON.stringify(events)}`);
  assert.ok(
    events.slice(swapIdx + 1).some((e) => e.op === "fsync" && e.path === path.resolve(dataDir)),
    `rename 뒤 디렉터리를 fsync 해야 한다: ${JSON.stringify(events)}`,
  );
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
});

test("복원은 안전백업을 정리(prune)하지 않는다 — 보존 상한(20개)에서 가장 오래된 원본으로 거듭 복원해도 원본과 다른 세대가 남는다 (ARCH-1)", async (t) => {
  // 라운드 1 결함: 복원 전 스냅샷 보관(storeSqlcipherSafetySnapshot)이 보존 정책 prune 을 함께 불러, 복원할 때마다 가장 오래된
  // secrets_* 세대를 지웠다 — 가장 오래된 백업으로 복원하면 그 원본까지 사라졌다(후보 콜드 경로는 prune 하지 않았다)
  makeUncleanDb(dbPath, testKey, { checkpointRows: 4, walRows: 1, prefix: "live" });
  const generations: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const name = `secrets_auto-scheduled_2026-09-${String(10 + i).padStart(2, "0")}T00-00-00.db`;
    makeVacuumBackup(path.join(safetyDir, name), testKey, 2, `g${i}`);
    const mtimeSec = Date.parse(`2026-09-${String(10 + i).padStart(2, "0")}T00:00:00Z`) / 1000;
    utimesSync(path.join(safetyDir, name), mtimeSec, mtimeSec); // prune 은 mtime 오래된 순으로 지운다
    generations.push(name);
  }
  // 연속 복원은 초마다 한다 — 같은 초면 복원 전 스냅샷 이름이 겹쳐 거부된다
  t.mock.timers.enable({ apis: ["Date"], now: FROZEN_NOW });
  for (let round = 1; round <= 2; round += 1) {
    const r = await restore(generations[0]);
    assert.equal(r.isError, false, `${round}회차 복원 실패: ${JSON.stringify(r.body)}`);
    sqlcipher.closeSqlcipher();
    const missing = generations.filter((g) => !existsSync(path.join(safetyDir, g)));
    assert.deepEqual(missing, [], `${round}회차: 복원이 원본·다른 세대를 지우면 안 된다`);
    assert.equal(
      readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")).length,
      round,
      "복원 전 스냅샷은 회차마다 하나씩 더해진다(20개 상한은 다음 정기 백업이 정리)",
    );
    t.mock.timers.tick(1_000);
  }
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["g0-0", "g0-1"], "가장 오래된 세대 내용으로 복원돼야 한다");
});

test("현재 DB 없이 hot rollback journal(-journal)이 남은 DR 복원: -journal 도 옮겨 응답에 알리고 새 main 위에 되감기지 않는다 (RC-2)", async () => {
  // 손상 안내대로 main·-wal·-shm 만 옮긴 모양 — 커밋 전에 중단된 쓰기의 hot -journal 이 남았다. 예전 DR 은 -wal·-shm 만 옮겨,
  // 사후 검증(read-write open)이 옛 journal 을 새 main 에 되감아 "malformed" 로 실패하고 복원본까지 치워 운영 DB 가 사라졌다
  makeHotJournalDb(dbPath, testKey, 60);
  const quarantine = mkdtempSync(path.join(tmpRoot, "quarantine-"));
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${dbPath}${suffix}`)) fs.renameSync(`${dbPath}${suffix}`, path.join(quarantine, `secrets.db${suffix}`));
  }
  assert.ok(existsSync(`${dbPath}-journal`), "전제: hot -journal 만 남았다");
  const journalHash = sha256(`${dbPath}-journal`);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 5, "bk");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `DR 복원 실패: ${JSON.stringify(r.body)}`);
  assert.equal(existsSync(`${dbPath}-journal`), false, "옛 hot journal 이 새 main 옆에 남으면 다음 read-write open 이 되감는다");
  const orphans = r.body.orphanSidecarFiles as string[];
  const journal = orphans.find((f) => f.endsWith("-journal"));
  assert.ok(journal, `옮긴 -journal 을 응답에 알려야 한다: ${JSON.stringify(r.body)}`);
  assert.equal(sha256(path.join(dataDir, journal)), journalHash, "옮긴 -journal 은 내용 그대로 보관한다");
  sqlcipher.closeSqlcipher();
  // 다음 운영 연결(initSqlcipher 와 같은 read-write open)이 보게 될 상태
  const conn = openKeyed(dbPath, testKey);
  try {
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    assert.equal((conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt, 5);
  } finally {
    conn.close();
  }
});

/**
 * 파일 권한 비트.
 *
 * @param filePath - 대상 파일
 */
function modeOf(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

/**
 * 운영 DB 파일 세트를 initSqlcipher 가 umask 022 로 만든 것과 같은 0644 로 맞춘다 (-wal·-shm 은 SQLite 가 main 모드를 따른다).
 *
 * @param mainPath - main 경로 (없는 형제 파일은 건너뛴다)
 */
function make0644(mainPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(`${mainPath}${suffix}`)) chmodSync(`${mainPath}${suffix}`, 0o644);
  }
}

test("성공한 복원은 교체된 옛 main 보존본을 0600 으로 남긴다 — 원래 DB 가 0644 여도 (RB-L1)", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 10, walRows: 2, prefix: "live" });
  make0644(dbPath);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
  assert.equal(modeOf(dbPath), 0o644, "전제: 운영 DB 가 0644");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `복원 실패: ${JSON.stringify(r.body)}`);
  const previous = String(r.body.previousDbFile);
  assert.ok(existsSync(path.join(dataDir, previous)), `옛 main 보존본: ${readdirSync(dataDir).join(", ")}`);
  assert.equal(modeOf(path.join(dataDir, previous)), 0o600, "옛 main 보존본이 원래 DB 의 0644 를 물려받으면 안 된다 (OLD·후보 사본은 0600)");
  // 복원이 남기는 나머지 사본 — 새 main 과 안전백업 디렉터리의 복원 전 스냅샷
  assert.equal(modeOf(dbPath), 0o600);
  const preRestore = readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_"));
  assert.equal(preRestore.length, 1);
  assert.equal(modeOf(path.join(safetyDir, preRestore[0])), 0o600);
});

test("성공한 DR 복원은 옮긴 고아 -wal·-shm 도 0600 으로 남긴다 (RB-L1)", async () => {
  const orphanDir = mkdtempSync(path.join(tmpdir(), "zime-rbl1-orphan-"));
  const orphan = path.join(orphanDir, "secrets.db");
  makeUncleanDb(orphan, testKey, { checkpointRows: 5, walRows: 3, prefix: "orphan" });
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${orphan}${suffix}`, `${dbPath}${suffix}`);
  rmSync(orphanDir, { recursive: true, force: true });
  make0644(dbPath);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 2, "dr");

  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `DR 복원 실패: ${JSON.stringify(r.body)}`);
  const orphans = r.body.orphanSidecarFiles as string[];
  assert.equal(orphans.length, 2, JSON.stringify(r.body));
  for (const name of orphans) assert.equal(modeOf(path.join(dataDir, name)), 0o600, `옮겨 보관한 고아 파일도 0600: ${name}`);
  assert.equal(modeOf(dbPath), 0o600);
});

test("보존본 chmod 가 실패해도 복원은 성공으로 끝나고 경고만 남긴다 — 교체·사후 검증은 끝났다 (RB-L1)", async (t) => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 6, walRows: 1, prefix: "live" });
  make0644(dbPath);
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  const origChmod = fs.chmodSync;
  let refused = 0;
  // sqlcipherRestore.ts 는 fs 의 이름 있는 export 를 쓰므로 fs 객체를 바꾼 뒤 ESM export 에 반영한다
  const chmodMock = t.mock.method(fs, "chmodSync", (p: fs.PathLike, mode: fs.Mode) => {
    if (String(p).includes(".pre-restore-")) {
      refused += 1;
      throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
    }
    return origChmod(p, mode);
  });
  syncBuiltinESMExports();
  let r: Awaited<ReturnType<typeof restore>>;
  try {
    r = await restore(BACKUP);
  } finally {
    chmodMock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(r.isError, false, `chmod 실패로 성공한 복원을 실패로 보고하면 안 된다: ${JSON.stringify(r.body)}`);
  assert.equal(refused, 1, "옛 main 보존본 chmod 를 한 번 시도해야 한다");
  const previous = String(r.body.previousDbFile);
  assert.ok(
    logged.some((line) => line.includes("[WARN]") && line.includes(previous) && line.includes("chmod 600")),
    `보존본 경로와 수동 조치를 경고로 남겨야 한다: ${logged.join("\n")}`,
  );
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"], "복원 결과는 그대로다");
});
