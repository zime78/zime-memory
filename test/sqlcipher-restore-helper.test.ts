/**
 * G7·RF5 — scripts/sqlcipher-snapshot.mjs --restore (ssh-backup.sh restore 가 쓰는 빌드 없는 복원)가 TS 복원 세션과
 * 같은 결과를 낸다(동등성). 두 구현은 같은 순서를 따르므로 한쪽만 고치면 이 테스트나 TS 테스트 중 하나가 깨진다.
 *
 * 검증 (도우미를 직접 실행 — 테스트 전용 난수 키, 임시 디렉터리):
 *   - 콜드 + stale WAL(체크포인트 뒤 일부 페이지만 WAL): exit 0, 결과는 원본 내용 그대로·integrity ok, 옆에 -wal·-shm 없음,
 *     복원 전 스냅샷(0600)과 옛 main 보존본은 WAL 커밋까지 담은 단독 완전 파일
 *   - 다른 프로세스가 연결을 열어 둠 / 키 불일치 / 현재 DB 손상 / 원본 필수 열 누락: exit 1, main·-wal 불변,
 *     복원 전 스냅샷·보존본·스테이징 파일 없음
 *   라운드 1 보완(TS 와 같은 동작 — OD8 동등성): host 복원 가드(OD1, 가짜 docker), 다른 복원의 배타 잠금은 BUSY 로 분류(X7),
 *   현재 DB 가 없는 DR 의 고아 -wal·-shm 이동·보고와 link 미지원 FS 의 rename 대체, 교체 전 스테이징·교체 뒤 디렉터리 fsync
 *   (preload 로 fs 호출 순서 기록). docker 는 모든 시나리오에서 가짜다.
 *   RB-L1(TS 와 같은 동작): 성공하면 옛 main 보존본·DR 의 옮긴 고아 사이드카를 0600 으로 남기고(원래 DB 0644 여도), chmod 가
 *   실패하면 exit 0 + 경고, 사후 검증 실패 경로는 보존본 모드를 바꾸지 않는다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import {
  installFakeDocker,
  mainWalHashes,
  makeHotJournalDb,
  makeUncleanDb,
  makeVacuumBackup,
  openKeyed,
  probeCopy,
  startHolder,
} from "./support/sqlcipherRestoreFixtures.js";

const HELPER = path.resolve("scripts/sqlcipher-snapshot.mjs");
const FS_TRACE = path.resolve("test/fixtures/fs-restore-trace.mjs");
/** 사후 검증 실패 주입 preload (F2 — integrity_check 손상·행 수 불일치, 교체 뒤에만) */
const FAIL_VERIFY = path.resolve("test/fixtures/fail-sqlcipher-integrity.mjs");
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-helper-"));
const fakeBin = path.join(tmpRoot, "bin");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");

/**
 * 시나리오 디렉터리를 만든다.
 *
 * @param name - 시나리오 이름
 */
function scenario(name: string) {
  const root = path.join(tmpRoot, name);
  const data = path.join(root, "data");
  const safety = path.join(root, "safety");
  mkdirSync(data, { recursive: true });
  mkdirSync(safety, { recursive: true });
  return { root, data, safety, dbPath: path.join(data, "secrets.db"), source: path.join(root, "restore-source.db"), pre: path.join(safety, "secrets_pre-remote-restore_t.db") };
}

/**
 * 도우미 --restore 를 실행한다 (셸 환경 비상속, docker 는 가짜 — 기본은 실행 중 컨테이너 없음).
 *
 * @param s - 시나리오
 * @param key - 도우미에 넘길 키
 * @param opts.env - 추가 환경변수 (가짜 docker·preload 제어)
 * @param opts.trace - true 면 fs 호출 순서를 기록하는 preload 를 붙인다 (s.root/fs-trace.jsonl)
 * @param opts.preload - 추가로 붙일 preload 파일 (F2 사후 검증 실패 주입)
 */
function runRestore(
  s: ReturnType<typeof scenario>,
  key = testKey,
  opts: { env?: Record<string, string>; trace?: boolean; preload?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const preload = [
    ...(opts.trace ? ["--import", pathToFileURL(FS_TRACE).href] : []),
    ...(opts.preload ? ["--import", pathToFileURL(opts.preload).href] : []),
  ];
  const r = spawnSync(process.execPath, [...preload, HELPER, "--restore", s.dbPath, s.source, s.pre], {
    encoding: "utf8",
    env: {
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
      ZIME_ENCRYPTION_KEY: key,
      ...(opts.trace ? { ZM_TEST_FS_TRACE: path.join(s.root, "fs-trace.jsonl") } : {}),
      ...opts.env,
    },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * preload 가 남긴 fs 호출 기록을 읽는다.
 *
 * @param s - 시나리오
 */
function readTrace(s: ReturnType<typeof scenario>): Array<{ op: string; path?: string; from?: string; to?: string }> {
  return readFileSync(path.join(s.root, "fs-trace.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { op: string; path?: string; from?: string; to?: string });
}

/**
 * 교체를 시작하지 않았음을 확인한다.
 *
 * @param s - 시나리오
 */
function assertNoArtifacts(s: ReturnType<typeof scenario>): void {
  assert.equal(existsSync(s.pre), false, "복원 전 스냅샷을 남기면 안 된다");
  assert.deepEqual(readdirSync(s.data).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")), []);
}

/**
 * 단독 파일을 테스트 키로 열어 이름 목록을 읽는다 (옆 -wal 없음 확인 포함).
 *
 * @param filePath - 단독 파일
 */
function standaloneNames(filePath: string): string[] {
  assert.equal(existsSync(`${filePath}-wal`), false);
  const conn = openKeyed(filePath, testKey, true);
  try {
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    return (conn.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    conn.close();
  }
}

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
  installFakeDocker(fakeBin);
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("--restore: 콜드 + stale WAL 에서도 원본 내용 그대로 복원하고 복원 전 스냅샷·옛 main 을 남긴다 (G7)", () => {
  const s = scenario("cold");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 5, "bk");

  const r = runRestore(s);
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  assert.equal(existsSync(`${s.dbPath}-wal`), false, "새 main 옆에 옛 -wal 이 남으면 안 된다");
  assert.equal(existsSync(`${s.dbPath}-shm`), false);
  assert.deepEqual(standaloneNames(s.dbPath), ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"]);
  assert.equal(statSync(s.dbPath).mode & 0o777, 0o600, "복원된 DB 는 0600");

  assert.equal(statSync(s.pre).mode & 0o777, 0o600);
  assert.equal(standaloneNames(s.pre).length, 33, "복원 전 스냅샷에 WAL 커밋까지 있어야 한다");
  const previous = readdirSync(s.data).filter((f) => f.startsWith("secrets.db.pre-restore-"));
  assert.equal(previous.length, 1);
  assert.equal(standaloneNames(path.join(s.data, previous[0])).length, 33, "옛 main 은 WAL 을 합친 단독 완전 파일");
  assert.deepEqual(readdirSync(s.data).filter((f) => f.includes(".restore-")), [], "스테이징을 남기지 않는다");
});

test("--restore: 다른 프로세스가 WAL 연결을 열어 두면 거부하고 DB 를 바꾸지 않는다 (RF5)", async () => {
  const s = scenario("holder");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const holder = await startHolder(s.dbPath, testKey, "rw");
  try {
    await holder.call({ op: "write", count: 2, prefix: "held" });
    const before = mainWalHashes(s.dbPath);
    const r = runRestore(s);
    assert.equal(r.status, 1, `다른 연결이 있으면 거부해야 한다: ${r.stdout}`);
    assert.match(r.stderr, /다른 프로세스·연결/);
    assert.match(r.stderr, /SQLCipher 복원 절차/, "거부 문구는 host 복원 절차를 안내해야 한다 (OD1)");
    assert.deepEqual(mainWalHashes(s.dbPath), before);
    assert.equal((await holder.call({ op: "count" })).rows, 12);
    assertNoArtifacts(s);
  } finally {
    await holder.stop();
  }
});

test("--restore: 키 불일치·현재 DB 손상·원본 필수 열 누락이면 exit 1 이고 현재 DB 를 바꾸지 않는다", () => {
  const wrong = scenario("wrongkey");
  makeUncleanDb(wrong.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(wrong.source, testKey, 5, "bk");
  const wrongBefore = mainWalHashes(wrong.dbPath);
  const w = runRestore(wrong, randomBytes(32).toString("hex"));
  assert.equal(w.status, 1, w.stdout);
  assert.deepEqual(mainWalHashes(wrong.dbPath), wrongBefore);
  assertNoArtifacts(wrong);

  const corrupt = scenario("corrupt");
  const oldDb = path.join(corrupt.root, "old", "secrets.db");
  makeUncleanDb(oldDb, testKey, { checkpointRows: 30, walRows: 3, prefix: "old" });
  makeVacuumBackup(corrupt.dbPath, testKey, 3, "other");
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${oldDb}${suffix}`, `${corrupt.dbPath}${suffix}`);
  assert.notEqual(probeCopy(corrupt.dbPath, testKey).integrity, "ok", "전제: 현재 DB 가 stale WAL 로 손상");
  makeVacuumBackup(corrupt.source, testKey, 5, "bk");
  const corruptBefore = mainWalHashes(corrupt.dbPath);
  const c = runRestore(corrupt);
  assert.equal(c.status, 1, c.stdout);
  assert.match(c.stderr, /현재 secrets DB 를 현재 키로 검증할 수 없어/);
  assert.deepEqual(mainWalHashes(corrupt.dbPath), corruptBefore, "손상 DB 를 read-write 로 열어 체크포인트하면 안 된다");
  assertNoArtifacts(corrupt);

  const foreign = scenario("foreign");
  makeUncleanDb(foreign.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(foreign.source, testKey, 0, "x", "CREATE TABLE secrets (id TEXT PRIMARY KEY);");
  const foreignBefore = mainWalHashes(foreign.dbPath);
  const f = runRestore(foreign);
  assert.equal(f.status, 1, f.stdout);
  assert.match(f.stderr, /필수 열 없음/);
  assert.deepEqual(mainWalHashes(foreign.dbPath), foreignBefore);
  assertNoArtifacts(foreign);
});

test("--restore: 이 DB 를 bind mount 한 api·worker 가 실행 중이면 host 복원 가드가 거부한다 — 마운트하지 않았으면 진행 (OD1)", () => {
  const s = scenario("od1");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const mounts = path.join(s.root, "mounts.tsv");
  writeFileSync(mounts, `zime-memory-worker\t${s.root}\n`);
  const before = mainWalHashes(s.dbPath);
  // 이름이 여럿인 컨테이너(쉼표로 이어짐)도 가드 대상으로 알아봐야 한다
  const refused = runRestore(s, testKey, { env: { ZM_FAKE_DOCKER_PS: "zmfix2-alias,zime-memory-worker", ZM_FAKE_DOCKER_MOUNTS: mounts } });
  assert.equal(refused.status, 1, `컨테이너가 같은 DB 를 열 수 있으면 거부해야 한다: ${refused.stdout}`);
  assert.match(refused.stderr, /host 복원 가드/);
  assert.match(refused.stderr, /zime-memory-worker/);
  assert.deepEqual(mainWalHashes(s.dbPath), before);
  assertNoArtifacts(s);

  const unknown = runRestore(s, testKey, { env: { ZM_FAKE_DOCKER_PS_RC: "1", ZM_FAKE_DOCKER_PS_STDERR: "permission denied" } });
  assert.equal(unknown.status, 1, "docker ps 가 원인 불명으로 실패하면 거부한다 (fail-closed)");
  assert.match(unknown.stderr, /가동 여부를 확인할 수 없어/);
  assertNoArtifacts(s);

  writeFileSync(mounts, `zime-memory-worker\t${path.join(tmpRoot, "elsewhere-does-not-matter")}\n`);
  mkdirSync(path.join(tmpRoot, "elsewhere-does-not-matter"), { recursive: true });
  const other = runRestore(s, testKey, { env: { ZM_FAKE_DOCKER_PS: "zime-memory-worker", ZM_FAKE_DOCKER_MOUNTS: mounts } });
  assert.equal(other.status, 0, `이 DB 를 마운트하지 않으면 진행한다: ${other.stdout}\n${other.stderr}`);
  assert.match(other.stderr, /마운트하지 않아 진행/);
  assert.deepEqual(standaloneNames(s.dbPath), ["bk-0", "bk-1", "bk-2"]);
});

test("--restore: 다른 복원이 배타 잠금을 쥔 동안에는 기다리지 않고 BUSY 로 분류해 '끝난 뒤 다시 실행' 으로 거부한다 (X7)", async () => {
  const s = scenario("busy");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const holder = await startHolder(s.dbPath, testKey, "rw");
  try {
    assert.equal((await holder.call({ op: "exclusive" })).ok, true, "전제: 보유자가 배타 잠금을 잡는다");
    const before = mainWalHashes(s.dbPath);
    const started = Date.now();
    const r = runRestore(s);
    const elapsedMs = Date.now() - started;
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /진행 중인 복원이 끝난 뒤 다시 실행/);
    assert.doesNotMatch(r.stderr, /현재 키로 검증할 수 없어/, "손상으로 오진하면 안 된다");
    assert.ok(elapsedMs < 4_000, `busy timeout(5초)을 기다리면 안 된다: ${elapsedMs}ms`);
    assert.deepEqual(mainWalHashes(s.dbPath), before);
    assertNoArtifacts(s);
  } finally {
    await holder.stop();
  }
});

test("--restore: 현재 DB 가 없는 DR 은 고아 -wal·-shm 을 옮겨 알리고, 스테이징 fsync 뒤 link·디렉터리 fsync 한다", () => {
  const s = scenario("dr");
  const orphan = path.join(s.root, "orphan", "secrets.db");
  makeUncleanDb(orphan, testKey, { checkpointRows: 5, walRows: 3, prefix: "orphan" });
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${orphan}${suffix}`, `${s.dbPath}${suffix}`);
  makeVacuumBackup(s.source, testKey, 4, "dr");

  const r = runRestore(s, testKey, { trace: true });
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  const moved = readdirSync(s.data).filter((f) => /^secrets\.db\.pre-restore-.+\.db-(wal|shm)$/.test(f));
  assert.equal(moved.length, 2, `고아 -wal·-shm 을 보존 이름으로 옮겨야 한다: ${readdirSync(s.data).join(", ")}`);
  for (const name of moved) assert.ok(r.stdout.includes(name), `옮긴 고아 파일을 출력으로 알려야 한다: ${r.stdout}`);
  assert.equal(existsSync(s.pre), false, "현재 DB 가 없었으니 복원 전 스냅샷도 없다");
  assert.deepEqual(standaloneNames(s.dbPath), ["dr-0", "dr-1", "dr-2", "dr-3"], "고아 WAL 이 새 main 위에 재생되면 안 된다");
  assert.equal(statSync(s.dbPath).mode & 0o777, 0o600);

  const events = readTrace(s);
  const linkIdx = events.findIndex((e) => e.op === "link" && e.to === path.resolve(s.dbPath));
  assert.ok(linkIdx >= 0, JSON.stringify(events));
  const stagedFsync = events.findIndex((e) => e.op === "fsync" && e.path === events[linkIdx].from);
  assert.ok(stagedFsync >= 0 && stagedFsync < linkIdx, `link 전에 스테이징을 fsync 해야 한다: ${JSON.stringify(events)}`);
  assert.ok(events.slice(linkIdx + 1).some((e) => e.op === "fsync" && e.path === path.resolve(s.data)), JSON.stringify(events));
});

test("--restore: DR 에서 link 를 지원하지 않는 파일시스템이면 rename 으로 대체해 복원한다", () => {
  const s = scenario("dr-nolink");
  makeVacuumBackup(s.source, testKey, 2, "nolink");
  const r = runRestore(s, testKey, { trace: true, env: { ZM_TEST_LINK_UNSUPPORTED: s.dbPath } });
  assert.equal(r.status, 0, `link 미지원 FS 에서도 복원돼야 한다: ${r.stdout}\n${r.stderr}`);
  const events = readTrace(s);
  assert.ok(events.some((e) => e.op === "link" && e.to === path.resolve(s.dbPath)), "먼저 link(EEXIST 보호)를 시도해야 한다");
  assert.ok(events.some((e) => e.op === "rename" && e.to === path.resolve(s.dbPath)), "link 가 안 되면 rename 으로 대체한다");
  assert.deepEqual(standaloneNames(s.dbPath), ["nolink-0", "nolink-1"]);
  assert.deepEqual(readdirSync(s.data).filter((f) => f.includes(".restore-")), [], "스테이징을 남기지 않는다");
});

test("--restore: 현재 DB 가 있으면 교체(rename) 전에 스테이징을, 교체 뒤 디렉터리를 fsync 한다", () => {
  const s = scenario("fsync");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 10, walRows: 2, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const r = runRestore(s, testKey, { trace: true });
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  const events = readTrace(s);
  const swapIdx = events.findIndex((e) => e.op === "rename" && e.to === path.resolve(s.dbPath) && String(e.from).includes(".secrets.db.restore-"));
  assert.ok(swapIdx >= 0, JSON.stringify(events));
  const stagedFsync = events.findIndex((e) => e.op === "fsync" && e.path === events[swapIdx].from);
  assert.ok(stagedFsync >= 0 && stagedFsync < swapIdx, `rename 전에 스테이징을 fsync 해야 한다: ${JSON.stringify(events)}`);
  assert.ok(events.slice(swapIdx + 1).some((e) => e.op === "fsync" && e.path === path.resolve(s.data)), JSON.stringify(events));
  assert.deepEqual(standaloneNames(s.dbPath), ["bk-0", "bk-1", "bk-2"]);
});

test("--restore: 현재 DB 없이 hot rollback journal(-journal)이 남은 DR 은 -journal 도 옮겨 알리고, 다음 read-write open 이 되감지 않는다 (RC-2)", () => {
  const s = scenario("dr-hot-journal");
  // 손상 안내대로 main·-wal·-shm 만 옮긴 모양 — 예전 도우미는 -journal 을 남겨 사후 검증이 "attempt to write a readonly
  // database" 로 실패했고(이전 DB: 없음), 다음 운영 연결이 옛 journal 을 새 main 에 되감아 인덱스가 손상됐다
  makeHotJournalDb(s.dbPath, testKey, 60);
  rmSync(s.dbPath, { force: true });
  assert.ok(existsSync(`${s.dbPath}-journal`), "전제: hot -journal 만 남았다");
  makeVacuumBackup(s.source, testKey, 4, "dr");

  const r = runRestore(s);
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  assert.equal(existsSync(`${s.dbPath}-journal`), false, "옛 hot journal 이 새 main 옆에 남으면 안 된다");
  const moved = readdirSync(s.data).filter((f) => /^secrets\.db\.pre-restore-.+\.db-journal$/.test(f));
  assert.equal(moved.length, 1, `-journal 을 보존 이름으로 옮겨야 한다: ${readdirSync(s.data).join(", ")}`);
  assert.ok(r.stdout.includes(moved[0]), `옮긴 -journal 을 출력으로 알려야 한다: ${r.stdout}`);
  const conn = openKeyed(s.dbPath, testKey); // 다음 운영 연결(initSqlcipher)과 같은 read-write open
  try {
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    assert.deepEqual(
      (conn.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name),
      ["dr-0", "dr-1", "dr-2", "dr-3"],
    );
  } finally {
    conn.close();
  }
});

test("--restore: docker CLI 가 PATH 에 없으면 macOS 는 거부하고(우회 env \"1\" 로만 진행), Linux(컨테이너 안)는 진행한다 — TS 와 같은 판정 (RC-1)", () => {
  const s = scenario("no-docker-cli");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const noDocker = mkdtempSync(path.join(tmpRoot, "path-without-docker-"));
  const before = mainWalHashes(s.dbPath);
  let r = runRestore(s, testKey, { env: { PATH: noDocker } }); // node 는 절대경로(process.execPath)로 실행한다
  if (process.platform === "darwin") {
    assert.equal(r.status, 1, `macOS 에서 docker 를 못 찾으면 거부해야 한다: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /docker CLI 를 PATH 에서 찾지 못해/);
    assert.match(r.stderr, /ZIME_RESTORE_SKIP_DOCKER_GUARD=1/);
    assert.deepEqual(mainWalHashes(s.dbPath), before);
    assertNoArtifacts(s);
    const notOne = runRestore(s, testKey, { env: { PATH: noDocker, ZIME_RESTORE_SKIP_DOCKER_GUARD: "true" } });
    assert.equal(notOne.status, 1, `우회 env 는 정확히 "1" 일 때만 인정한다: ${notOne.stderr}`);
    assertNoArtifacts(s);
    r = runRestore(s, testKey, { env: { PATH: noDocker, ZIME_RESTORE_SKIP_DOCKER_GUARD: "1" } });
    assert.match(r.stderr, /ZIME_RESTORE_SKIP_DOCKER_GUARD=1/, "우회했다는 경고를 남긴다");
  }
  assert.equal(r.status, 0, `Linux(컨테이너 안) 또는 명시 우회면 진행한다: ${r.stdout}\n${r.stderr}`);
  assert.deepEqual(standaloneNames(s.dbPath), ["bk-0", "bk-1", "bk-2"]);
});

test("--restore: 복원 전 스냅샷 VACUUM INTO 가 쓰는 도중 실패해도(파일 크기 제한) 정상 이름의 미검증 파일을 남기지 않고 현재 DB 내용은 그대로다 (ARCH-3·F1)", () => {
  const s = scenario("pre-snapshot-write-fail");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 1500, walRows: 2, prefix: "live" }); // 큰 현재 DB — 스냅샷이 제한을 넘는다
  makeVacuumBackup(s.source, testKey, 3, "bk"); // 작은 원본 — 스테이징은 제한 안에 든다
  assert.ok(statSync(s.dbPath).size > 300 * 1024, "전제: 현재 DB 가 파일 크기 제한(150 KiB)보다 크다");
  const before = probeCopy(s.dbPath, testKey);
  // RLIMIT_FSIZE 로 VACUUM INTO 가 쓰는 도중 EFBIG 으로 실패하게 한다(SIGXFSZ 는 무시해 쓰기 오류로 받는다).
  // bash 는 --norc·stdin 비연결로 사용자 rc 파일을 읽지 않게 한다(소켓 stdin 이면 ~/.bashrc 를 읽는다)
  const r = spawnSync(
    "/bin/bash",
    ["--norc", "--noprofile", "-c", 'trap "" XFSZ; ulimit -f 150; exec "$0" "$@"', process.execPath, HELPER, "--restore", s.dbPath, s.source, s.pre],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: `${fakeBin}${path.delimiter}/usr/bin:/bin`, HOME: s.root, ZIME_ENCRYPTION_KEY: testKey },
    },
  );
  assert.equal(r.status, 1, `쓰기 실패는 exit 1 이어야 한다: ${r.stdout}\n${r.stderr}`);
  assert.match(r.stderr, /\[sqlcipher-snapshot\] 실패: /);
  assert.equal(existsSync(s.pre), false, "VACUUM INTO 가 실패하면 만든 스냅샷 파일(0바이트·부분)을 지워야 한다 — 남으면 백업으로 오인된다");
  assert.deepEqual(readdirSync(s.data).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")), [], "교체를 시작하지 않는다");
  const after = probeCopy(s.dbPath, testKey);
  assert.equal(after.integrity, "ok");
  assert.deepEqual(after.names, before.names, "현재 DB 내용은 그대로여야 한다");
});

test("--restore: 교체 뒤 사후 검증이 실패하면(integrity_check 손상·행 수 불일치) exit 1 이고 이전 DB 보존 경로를 알린다 — 자동으로 되돌리지 않는다 (F2·OD8)", () => {
  for (const [name, env, reason] of [
    ["integrity", { ZM_TEST_FAIL_INTEGRITY_MATCH: "" }, /복원 후 검증 실패 \(integrity_check=\*\*\* in database main/],
    ["rowcount", { ZM_TEST_COUNT_DELTA_MATCH: "" }, /복원 후 행 수 불일치 \(4 ≠ 3\)/],
  ] as const) {
    const s = scenario(`post-verify-${name}`);
    makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
    makeVacuumBackup(s.source, testKey, 3, "bk");
    // 대상은 라이브 DB 이름과 정확히 같은 연결, 그것도 교체(옛 main 보존본 생성) 뒤에만 — 교체 전 현재 DB 검사는 통과한다
    const inject = Object.fromEntries(Object.keys(env).map((k) => [k, s.dbPath]));
    const r = runRestore(s, testKey, { preload: FAIL_VERIFY, env: { ...inject, ZM_TEST_FAIL_AFTER_SWAP: "1" } });
    assert.equal(r.status, 1, `[${name}] 사후 검증 실패는 exit 1: ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, reason, `[${name}] ${r.stderr}`);
    const previous = readdirSync(s.data).filter((f) => f.startsWith("secrets.db.pre-restore-"));
    assert.equal(previous.length, 1, `[${name}] 이전 DB 보존본이 남아야 한다: ${readdirSync(s.data).join(", ")}`);
    assert.ok(r.stderr.includes(`이전 DB: ${path.join(s.data, previous[0])}`), `[${name}] 수동 복구용 이전 DB 경로를 알려야 한다: ${r.stderr}`);
    assert.equal(standaloneNames(path.join(s.data, previous[0])).length, 10, `[${name}] 보존본은 WAL 을 합친 이전 DB 전체다`);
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

test("--restore: 성공하면 교체된 옛 main 보존본을 0600 으로 남긴다 — 원래 DB 가 0644 여도, TS 와 같다 (RB-L1·OD8)", () => {
  const s = scenario("rb-l1");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 10, walRows: 2, prefix: "live" });
  make0644(s.dbPath);
  makeVacuumBackup(s.source, testKey, 3, "bk");
  assert.equal(modeOf(s.dbPath), 0o644, "전제: 운영 DB 가 0644");

  const r = runRestore(s);
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  const previous = readdirSync(s.data).filter((f) => f.startsWith("secrets.db.pre-restore-"));
  assert.equal(previous.length, 1, readdirSync(s.data).join(", "));
  assert.equal(modeOf(path.join(s.data, previous[0])), 0o600, "옛 main 보존본이 원래 DB 의 0644 를 물려받으면 안 된다 (OLD·후보 사본은 0600)");
  assert.equal(modeOf(s.dbPath), 0o600);
  assert.equal(modeOf(s.pre), 0o600);
});

test("--restore: 성공한 DR 은 옮긴 고아 -wal·-shm 도 0600 으로 남긴다 (RB-L1)", () => {
  const s = scenario("rb-l1-dr");
  const orphan = path.join(s.root, "orphan", "secrets.db");
  makeUncleanDb(orphan, testKey, { checkpointRows: 5, walRows: 3, prefix: "orphan" });
  for (const suffix of ["-wal", "-shm"]) copyFileSync(`${orphan}${suffix}`, `${s.dbPath}${suffix}`);
  make0644(s.dbPath);
  makeVacuumBackup(s.source, testKey, 2, "dr");

  const r = runRestore(s);
  assert.equal(r.status, 0, `도우미 실패: ${r.stdout}\n${r.stderr}`);
  const moved = readdirSync(s.data).filter((f) => /^secrets\.db\.pre-restore-.+\.db-(wal|shm)$/.test(f));
  assert.equal(moved.length, 2, readdirSync(s.data).join(", "));
  for (const name of moved) assert.equal(modeOf(path.join(s.data, name)), 0o600, `옮겨 보관한 고아 파일도 0600: ${name}`);
});

test("--restore: 사후 검증이 실패하면 이전 DB 보존본의 모드를 바꾸지 않는다 — 수동 복구 대상은 교체 전 그대로다 (RB-L1 가드·OD8)", () => {
  const s = scenario("rb-l1-postverify");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  make0644(s.dbPath);
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const r = runRestore(s, testKey, { preload: FAIL_VERIFY, env: { ZM_TEST_FAIL_INTEGRITY_MATCH: s.dbPath, ZM_TEST_FAIL_AFTER_SWAP: "1" } });
  assert.equal(r.status, 1, `사후 검증 실패는 exit 1: ${r.stdout}\n${r.stderr}`);
  const previous = readdirSync(s.data).filter((f) => f.startsWith("secrets.db.pre-restore-"));
  assert.equal(previous.length, 1, readdirSync(s.data).join(", "));
  assert.equal(modeOf(path.join(s.data, previous[0])), 0o644, "실패 경로에서는 보존본(되돌릴 이전 DB) 권한을 건드리지 않는다");
});

test("--restore: 보존본 chmod 가 실패해도 exit 0 이고 경고만 남긴다 — 교체·사후 검증은 끝났다, TS 와 같다 (RB-L1·OD8)", () => {
  const s = scenario("rb-l1-chmod-fail");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 6, walRows: 1, prefix: "live" });
  make0644(s.dbPath);
  makeVacuumBackup(s.source, testKey, 3, "bk");
  const r = runRestore(s, testKey, { trace: true, env: { ZM_TEST_CHMOD_FAIL_MATCH: ".pre-restore-" } });
  assert.equal(r.status, 0, `chmod 실패로 성공한 복원을 실패로 보고하면 안 된다: ${r.stdout}\n${r.stderr}`);
  const previous = readdirSync(s.data).filter((f) => f.startsWith("secrets.db.pre-restore-"));
  assert.equal(previous.length, 1);
  assert.ok(readTrace(s).some((e) => e.op === "chmod" && e.path === path.join(path.resolve(s.data), previous[0])), "보존본 chmod 를 시도해야 한다");
  assert.match(r.stderr, /\[sqlcipher-snapshot\] 경고: .*chmod 600/, `수동 조치를 경고로 남겨야 한다: ${r.stderr}`);
  assert.ok(r.stderr.includes(previous[0]), `경고에 보존본 이름이 있어야 한다: ${r.stderr}`);
  assert.deepEqual(standaloneNames(s.dbPath), ["bk-0", "bk-1", "bk-2"]);
});
