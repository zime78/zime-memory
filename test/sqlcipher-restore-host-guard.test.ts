/**
 * OD1 — host 복원 가드: 이 secrets.db 를 bind mount 한 zime-memory api·worker 컨테이너가 실행 중이면 host 복원을 거부한다.
 *
 * 결함(G7 critic N5): host LaunchAgent·host CLI 와 컨테이너는 같은 `./data/secrets.db` 를 서로 다른 커널(macOS ↔ Docker VM)
 * 에서 연다. 커널이 다르면 SQLite 잠금이 보이지 않아 배타 잠금(RF5)으로는 컨테이너 연결을 감지하지 못한다. 그 상태로 host 에서
 * main 을 바꾸면 옛 inode 에 쓴 내용이 유실되고, 그 연결이 닫힐 때 경로 이름으로 새 DB 의 -wal·-shm 을 지울 수 있다.
 * owner 결정 OD1: host 절차(watchdog·daemon bootout → api·worker 정지 → host 복원) + 자동 가드(docker ps).
 *
 * 검증 (가짜 docker — 실제 Docker 를 부르지 않는다, 테스트 전용 난수 키, 임시 디렉터리):
 *   - 거부: api·worker 가 실행 중이고 bind 원본(심볼릭 링크 포함)이 이 DB 를 품는다 / 마운트 원본을 host 에서 확인할 수 없다 /
 *     docker ps·inspect 가 원인 불명으로 실패한다 → 오류, main·-wal 불변, 복원 부산물 없음
 *   - 진행: 가드 대상 컨테이너가 없다 / 실행 중이지만 이 DB 를 마운트하지 않았다(E2E·격리 DB) / Docker 데몬에 연결되지 않는다 /
 *     docker CLI 가 없다(컨테이너 안 = Linux) → 복원 성공
 *   - RC-1: docker CLI 가 PATH 에 없으면 macOS host 는 거부한다(비로그인 ssh·launchd 의 기본 PATH 에는 Docker Desktop 의
 *     /usr/local/bin 이 없어, 예전에는 컨테이너가 DB 를 연 채로도 경고만 남기고 교체했다). docker 가 없는 머신만
 *     ZIME_RESTORE_SKIP_DOCKER_GUARD=1 로 우회하고, 우회 env 는 docker CLI 가 있을 때의 판정을 끄지 않는다
 */
import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { installFakeDocker, mainWalHashes, makeUncleanDb, makeVacuumBackup, probeCopy } from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-od1-guard-"));
const dataDir = path.join(tmpRoot, "data");
const dbPath = path.join(dataDir, "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const fakeBin = path.join(tmpRoot, "bin");
const mountsFile = path.join(tmpRoot, "mounts.tsv");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const BACKUP = "secrets_manual_od1.db";
/** 가짜 docker 가 읽는 환경변수 — 테스트마다 초기화한다 */
const FAKE_DOCKER_ENV = [
  "ZM_FAKE_DOCKER_PS",
  "ZM_FAKE_DOCKER_PS_RC",
  "ZM_FAKE_DOCKER_PS_STDERR",
  "ZM_FAKE_DOCKER_MOUNTS",
  "ZM_FAKE_DOCKER_INSPECT_RC",
] as const;

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let restoreTool: typeof import("../src/tools/memoryRestore.js");
let restoreGuard: typeof import("../src/services/sqlcipherRestore.js");
let pathWithDocker = "";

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

/**
 * 가짜 docker 응답을 정한다.
 *
 * @param running - `docker ps` 가 보여 줄 실행 중 컨테이너 이름
 * @param mounts - 컨테이너별 bind 원본 경로
 */
function dockerState(running: string[], mounts: Record<string, string[]> = {}): void {
  process.env.ZM_FAKE_DOCKER_PS = running.join("\n");
  writeFileSync(
    mountsFile,
    Object.entries(mounts)
      .flatMap(([name, sources]) => sources.map((source) => `${name}\t${source}\n`))
      .join(""),
  );
  process.env.ZM_FAKE_DOCKER_MOUNTS = mountsFile;
}

/** 거부된 복원이 현재 DB·안전백업·data 디렉터리에 아무것도 남기지 않았는지 확인한다 */
function assertUntouched(before: ReturnType<typeof mainWalHashes>): void {
  assert.deepEqual(mainWalHashes(dbPath), before, "거부한 복원이 main·-wal 을 바꾸면 안 된다");
  assert.deepEqual(readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-restore_")), [], "복원 전 스냅샷도 없어야 한다");
  assert.deepEqual(readdirSync(dataDir).filter((f) => f.includes(".pre-restore-") || f.includes(".restore-")), []);
}

before(async () => {
  installFakeDocker(fakeBin);
  pathWithDocker = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.PATH = pathWithDocker;
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;
  sqlcipher = await import("../src/services/sqlcipherService.js");
  restoreTool = await import("../src/tools/memoryRestore.js");
  restoreGuard = await import("../src/services/sqlcipherRestore.js");
});

beforeEach(() => {
  sqlcipher.closeSqlcipher();
  for (const name of FAKE_DOCKER_ENV) delete process.env[name];
  delete process.env.ZIME_RESTORE_SKIP_DOCKER_GUARD;
  process.env.PATH = pathWithDocker;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(safetyDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(safetyDir, { recursive: true, mode: 0o700 });
  makeUncleanDb(dbPath, testKey, { checkpointRows: 8, walRows: 2, prefix: "live" });
  makeVacuumBackup(path.join(safetyDir, BACKUP), testKey, 3, "bk");
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("api 컨테이너가 실행 중이고 이 DB 디렉터리를 bind mount 하면 host 복원을 거부한다 (OD1)", async () => {
  dockerState(["buzz-local-relay-1", "zime-memory-api"], { "zime-memory-api": [dataDir] });
  const before = mainWalHashes(dbPath);
  const r = await restore(BACKUP);
  assert.equal(r.isError, true, `컨테이너가 DB 를 열 수 있으면 거부해야 한다: ${r.text}`);
  assert.match(r.text, /host 복원 가드/);
  assert.match(r.text, /zime-memory-api/);
  assert.match(r.text, /docker compose stop zime-memory-api zime-memory-worker/);
  assertUntouched(before);
});

test("worker 의 bind 원본이 DB 의 상위 디렉터리를 가리키는 심볼릭 링크여도 같은 곳(dev:ino)으로 보고 거부한다", async () => {
  const link = path.join(tmpRoot, "compose-project-link");
  rmSync(link, { force: true });
  symlinkSync(tmpRoot, link);
  // 이름이 여럿인 컨테이너는 docker ps 가 쉼표로 이어 보여 준다 — 그래도 가드 대상으로 알아봐야 한다
  dockerState(["zmfix2-alias,zime-memory-worker"], { "zime-memory-worker": [path.join(tmpRoot, "unrelated"), link] });
  const before = mainWalHashes(dbPath);
  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /zime-memory-worker/);
  assertUntouched(before);
});

test("마운트 원본을 host 에서 확인할 수 없으면(예: VM 경로) 판단하지 못하므로 거부한다 (fail-closed)", async () => {
  dockerState(["zime-memory-api"], { "zime-memory-api": ["/host_mnt/zmfix2-does-not-exist/data"] });
  const before = mainWalHashes(dbPath);
  const r = await restore(BACKUP);
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /host 에서 경로 확인 불가/);
  assertUntouched(before);
});

test("docker ps·inspect 가 원인 불명으로 실패하면 가동 여부를 확인할 수 없으므로 거부한다 (fail-closed)", async () => {
  process.env.ZM_FAKE_DOCKER_PS_RC = "1";
  process.env.ZM_FAKE_DOCKER_PS_STDERR = "permission denied while trying to connect to the docker API";
  const before = mainWalHashes(dbPath);
  const ps = await restore(BACKUP);
  assert.equal(ps.isError, true, ps.text);
  assert.match(ps.text, /docker ps 로 api·worker 컨테이너 가동 여부를 확인할 수 없어/);
  assertUntouched(before);

  delete process.env.ZM_FAKE_DOCKER_PS_RC;
  delete process.env.ZM_FAKE_DOCKER_PS_STDERR;
  dockerState(["zime-memory-api"], { "zime-memory-api": [dataDir] });
  process.env.ZM_FAKE_DOCKER_INSPECT_RC = "1";
  const inspect = await restore(BACKUP);
  assert.equal(inspect.isError, true, inspect.text);
  assert.match(inspect.text, /마운트를 확인할 수 없어/);
  assertUntouched(before);
});

test("api·worker 가 실행 중이어도 이 DB 를 마운트하지 않았으면(E2E·격리 DB) 복원한다", async () => {
  const elsewhere = path.join(tmpRoot, "production-data");
  mkdirSync(elsewhere, { recursive: true });
  dockerState(["zime-memory-api", "zime-memory-worker"], {
    "zime-memory-api": [elsewhere],
    "zime-memory-worker": [elsewhere, path.join(dataDir, "..", "safety-backups")],
  });
  const r = await restore(BACKUP);
  assert.equal(r.isError, false, `같은 파일을 공유하지 않으면 막지 않는다: ${r.text}`);
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
});

test("가드 대상 컨테이너가 없거나 Docker 데몬에 연결되지 않으면 복원한다", async (t) => {
  // 연속 복원은 초마다 한다 — 같은 초면 복원 전 스냅샷 이름이 겹쳐 거부된다
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-01T00:00:00.000Z") });
  dockerState(["buzz-local-relay-1", "instagram-cardnews-local-web-1"], { "buzz-local-relay-1": [dataDir] });
  const none = await restore(BACKUP);
  assert.equal(none.isError, false, `api·worker 가 없으면 진행: ${none.text}`);

  sqlcipher.closeSqlcipher();
  t.mock.timers.tick(1_000);
  process.env.ZM_FAKE_DOCKER_PS_RC = "1";
  process.env.ZM_FAKE_DOCKER_PS_STDERR =
    "failed to connect to the docker API at unix:///zmfix2/docker.sock; check if the path is correct and if the daemon is running";
  const down = await restore(BACKUP);
  assert.equal(down.isError, false, `데몬이 꺼져 있으면 컨테이너도 돌 수 없다: ${down.text}`);

  sqlcipher.closeSqlcipher();
  t.mock.timers.tick(1_000);
  process.env.ZM_FAKE_DOCKER_PS_STDERR = "Cannot connect to the Docker daemon at tcp://127.0.0.1:1. Is the docker daemon running?";
  const downTcp = await restore(BACKUP);
  assert.equal(downTcp.isError, false, downTcp.text);

  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
});

test("docker CLI 가 PATH 에 없으면 macOS host 는 거부하고(fail-closed), 컨테이너 안(Linux)은 경고 뒤 진행하며, 우회 env 는 \"1\" 일 때만 macOS 를 진행시킨다 (RC-1)", async () => {
  const noDocker = mkdtempSync(path.join(tmpRoot, "path-without-docker-"));
  process.env.PATH = noDocker; // docker 는 설치돼 있지만 PATH 에 없는 비로그인 ssh·launchd 와 같은 상태
  try {
    await assert.rejects(restoreGuard.assertNoRunningContainerHoldsDb(dbPath, "darwin"), (err: Error) => {
      assert.match(err.message, /docker CLI 를 PATH 에서 찾지 못해/);
      assert.match(err.message, /PATH=\/usr\/local\/bin/, "PATH 에 docker 위치를 넣으라고 안내해야 한다");
      assert.match(err.message, /ZIME_RESTORE_SKIP_DOCKER_GUARD=1/);
      return true;
    });
    await restoreGuard.assertNoRunningContainerHoldsDb(dbPath, "linux"); // API 컨테이너 안 — 확인 수단이 없어 경고 뒤 진행
    process.env.ZIME_RESTORE_SKIP_DOCKER_GUARD = "true"; // "1" 만 우회로 인정한다
    await assert.rejects(restoreGuard.assertNoRunningContainerHoldsDb(dbPath, "darwin"), /docker CLI 를 PATH 에서 찾지 못해/);
    process.env.ZIME_RESTORE_SKIP_DOCKER_GUARD = "1"; // docker 가 설치되지 않은 macOS 머신의 명시 우회
    await restoreGuard.assertNoRunningContainerHoldsDb(dbPath, "darwin");
  } finally {
    process.env.PATH = pathWithDocker;
  }
  // 우회 env 는 docker CLI 가 있을 때의 판정을 끄지 않는다 — 컨테이너가 이 DB 를 마운트하면 그대로 거부
  dockerState(["zime-memory-api"], { "zime-memory-api": [dataDir] });
  await assert.rejects(restoreGuard.assertNoRunningContainerHoldsDb(dbPath, "darwin"), /이 secrets\.db 를 마운트하고 있어/);
});

test("restore 도구도 실행 host 의 플랫폼으로 같은 판정을 한다 — docker CLI 가 PATH 에 없으면 macOS 는 현재 DB 를 바꾸지 않고 거부, Linux(컨테이너 안)는 복원 (RC-1 배선)", async () => {
  const noDocker = mkdtempSync(path.join(tmpRoot, "path-without-docker-"));
  const before = mainWalHashes(dbPath);
  process.env.PATH = noDocker; // 복원 경로의 OS child(cp·mv·stat 등)는 절대경로라 PATH 가 필요 없다
  let r: Awaited<ReturnType<typeof restore>>;
  try {
    r = await restore(BACKUP);
  } finally {
    process.env.PATH = pathWithDocker;
  }
  if (process.platform === "darwin") {
    assert.equal(r.isError, true, `macOS host 에서 docker 를 못 찾으면 거부해야 한다: ${r.text}`);
    assert.match(r.text, /docker CLI 를 PATH 에서 찾지 못해/);
    assertUntouched(before);
    process.env.ZIME_RESTORE_SKIP_DOCKER_GUARD = "1";
    process.env.PATH = noDocker;
    try {
      r = await restore(BACKUP);
    } finally {
      process.env.PATH = pathWithDocker;
    }
  }
  assert.equal(r.isError, false, `Linux(컨테이너 안) 또는 명시 우회면 진행한다: ${r.text}`);
  sqlcipher.closeSqlcipher();
  assert.deepEqual(probeCopy(dbPath, testKey).names, ["bk-0", "bk-1", "bk-2"]);
});
