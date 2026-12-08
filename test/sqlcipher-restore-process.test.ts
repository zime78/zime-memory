/**
 * G7 — 실제 진입점(one-shot CLI 프로세스)에서 restore-sqlcipher 를 확인한다.
 *
 * 결함(후보 실측): one-shot CLI 는 process.exit, API 는 SIGTERM 핸들러의 process.exit 로 끝나며 closeSqlcipher 를
 * 부르지 않아 매 호출이 -wal 을 남겼다. 콜드 one-shot restore 는 그 stale WAL 을 새 main 위에 재생해 exit 3
 * "database disk image is malformed" 로 DB 를 손상시켰고, TMPDIR 0555 에서도 exit 0 이었다.
 *
 * 검증 (tsx 로 src 진입점을 띄운다 — 백엔드는 도달 불가 주소, 셸 환경 비상속, 테스트 전용 난수 키):
 *   - 콜드 one-shot restore: stale WAL 이 있어도 exit 0, 결과는 백업 내용 그대로·integrity ok
 *   - 콜드 one-shot restore + TMPDIR 0555: exit ≠ 0, main·-wal 불변
 *   - 로컬 모드 host 복원 가드(OD1): 이 DB 를 bind mount 한 api 컨테이너가 실행 중이면(가짜 docker) exit ≠ 0, main·-wal 불변
 *   docker 는 모든 시나리오에서 가짜다 — 테스트를 돌리는 host 의 실제 컨테이너(M4 운영)와 무관하게 결정적이다.
 *
 * 종료 시 연결 닫기(D2: CLI exit·API SIGTERM 에서 closeSqlcipher)는 보류(설계 D-G7-D2)라 그 검증 2건은 두지 않는다.
 * one-shot CLI·API 는 여전히 -wal 을 남길 수 있고, 위 콜드 restore 가 그 stale WAL 을 처리하는 것을 검증한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { installFakeDocker, mainWalHashes, makeUncleanDb, makeVacuumBackup, probeCopy } from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-proc-"));
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");

/**
 * 시나리오별 격리 디렉터리와 env 를 만든다 (process.env 를 퍼뜨리지 않는다 — ZIME_* 상속 차단).
 *
 * @param name - 시나리오 이름
 */
function scenario(name: string) {
  const root = path.join(tmpRoot, name);
  const dirs = { root, home: path.join(root, "home"), tmp: path.join(root, "tmp"), data: path.join(root, "data"), safety: path.join(root, "safety") };
  for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
  const fakeBin = path.join(root, "bin");
  installFakeDocker(fakeBin); // 실제 Docker 대신 — ZM_FAKE_DOCKER_* 가 없으면 실행 중 컨테이너 없음
  const env: Record<string, string> = {
    PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`,
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    SQLCIPHER_DB_PATH: path.join(dirs.data, "secrets.db"),
    ZIME_ENCRYPTION_KEY: testKey,
    ZIME_SAFETY_BACKUP_DIR: dirs.safety,
    ZIME_JOB_QUEUE_DIR: path.join(dirs.home, "queue"),
    QDRANT_URL: "http://127.0.0.1:1",
    EMBEDDING_PROVIDER: "off",
    CACHE_ENABLED: "false",
    TYPESENSE_ENABLED: "false",
    JIRA_MEM_ENABLED: "false",
    VAULTWARDEN_ENABLED: "false",
    LOG_LEVEL: "info",
    // tsx 는 기본적으로 TMPDIR 에 변환 캐시 디렉터리를 만든다 — TMPDIR 0555 시나리오에서 CLI 가 시작도 못 하고 죽어
    // 테스트가 헛통과하지 않도록 캐시를 끈다 (설치본 tsx 4.21.0: TSX_DISABLE_CACHE 면 메모리 Map 사용)
    TSX_DISABLE_CACHE: "1",
  };
  return { ...dirs, dbPath: path.join(dirs.data, "secrets.db"), env };
}

/**
 * src/cli/main.ts 를 로컬 모드로 한 번 실행한다.
 *
 * @param env - 격리 env
 * @param args - CLI 인자
 */
function runCli(env: Record<string, string>, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), "--no-remote", "--json", ...args], {
      cwd: process.cwd(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

const RESTORE = (bk: string) => ["restore", "--action", "restore-sqlcipher", "--backup-file", bk, "--confirm", "RESTORE"];

before(() => {
  mkdirSync(tmpRoot, { recursive: true });
});

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("콜드 one-shot CLI restore: stale WAL 이 있어도 exit 0 이고 결과는 백업 내용 그대로다 (G8R-1·G8L-2)", async () => {
  const s = scenario("cli-cold");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(s.safety, "secrets_manual_cli.db"), testKey, 5, "bk");

  const r = await runCli(s.env, RESTORE("secrets_manual_cli.db"));
  assert.equal(r.code, 0, `restore 실패: ${r.stdout}\n${r.stderr}`);
  const after = probeCopy(s.dbPath, testKey);
  assert.equal(after.integrity, "ok", JSON.stringify(after));
  assert.deepEqual(after.names, ["bk-0", "bk-1", "bk-2", "bk-3", "bk-4"]);

  const search = await runCli(s.env, ["search", "--store", "secrets", "--query", "bk"]);
  assert.equal(search.code, 0, `복원 뒤 secrets 조회 실패: ${search.stdout}\n${search.stderr}`);
});

test("콜드 one-shot CLI restore + TMPDIR 0555: exit ≠ 0 이고 현재 DB 를 바꾸지 않는다 (G8L-3)", async () => {
  const s = scenario("cli-rotmp");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(s.safety, "secrets_manual_cli.db"), testKey, 5, "bk");
  const roTmp = path.join(s.root, "ro-tmp");
  mkdirSync(roTmp);
  chmodSync(roTmp, 0o555);
  const before = mainWalHashes(s.dbPath);

  const r = await runCli({ ...s.env, TMPDIR: roTmp }, RESTORE("secrets_manual_cli.db"));
  chmodSync(roTmp, 0o755);
  assert.notEqual(r.code, 0, `복원 전 스냅샷을 못 만들면 성공하면 안 된다: ${r.stdout}`);
  assert.match(r.stdout, /TMPDIR/, `실패 원인이 복원 전 스냅샷 스테이징이어야 한다: ${r.stdout}\n${r.stderr}`);
  assert.deepEqual(mainWalHashes(s.dbPath), before);
  assert.equal(probeCopy(s.dbPath, testKey).rows, 33);
});

test("로컬 모드 CLI restore: 이 DB 를 bind mount 한 api 컨테이너가 실행 중이면 host 복원을 거부한다 (OD1 가드)", async () => {
  const s = scenario("cli-od1");
  makeUncleanDb(s.dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(s.safety, "secrets_manual_cli.db"), testKey, 5, "bk");
  const mounts = path.join(s.root, "mounts.tsv");
  writeFileSync(mounts, `zime-memory-api\t${s.data}\n`);
  const before = mainWalHashes(s.dbPath);

  const r = await runCli({ ...s.env, ZM_FAKE_DOCKER_PS: "zime-memory-api", ZM_FAKE_DOCKER_MOUNTS: mounts }, RESTORE("secrets_manual_cli.db"));
  assert.notEqual(r.code, 0, `컨테이너가 같은 DB 를 열 수 있으면 성공하면 안 된다: ${r.stdout}`);
  assert.match(r.stdout, /host 복원 가드/, `실패 원인이 host 복원 가드여야 한다: ${r.stdout}\n${r.stderr}`);
  assert.deepEqual(mainWalHashes(s.dbPath), before);
  assert.equal(probeCopy(s.dbPath, testKey).rows, 33);
});
