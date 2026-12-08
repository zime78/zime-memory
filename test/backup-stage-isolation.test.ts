/**
 * RF12 — SQLCipher 검증 스냅샷 실패가 무관한 백업 단계를 멈추지 않는다.
 *
 * 결함(후보 빌드):
 *   - 자동 백업 worker(autoBackupWorker.ts)가 로컬 SQLCipher 안전백업을 보호 없이 await 해, 검증 스냅샷이
 *     실패(integrity·키·스테이징)하면 child 가 exit 1 로 죽고 Qdrant 스냅샷·MinIO·NAS 등 6시간 주기 통합 백업
 *     전체와 결과 마커가 사라졌다.
 *   - SSH 원격 백업(backupToRemote)은 current/ 검증 스냅샷이 실패하면 safety-backups 동기화 전에 throw 했다.
 *
 * 검증:
 *   - worker: 격리 프로젝트 사본을 child 로 띄우고(Qdrant 클라이언트는 preload 스텁, 스냅샷 integrity 는 preload 로
 *     실패 주입) 부분 실패 exit 2, 결과 마커, 오류 목록에 SQLCipher 단계 실패 + 통합 백업 단계 결과가 함께 있는지 본다.
 *   - 원격: 가짜 ssh·rsync(인자 기록만)로 실행해 검증 실패 시에도 safety-backups 를 새 파일만 추가(--ignore-existing,
 *     --delete 없음)로 보내고,
 *     current/ 전송·원격 타임스탬프 스냅샷 없이 부분 실패로 throw 하는지 본다. 검증이 정상이면 기존처럼 --delete 미러링.
 * 라운드 1 보완(critic 채택):
 *   - K1: 닫힌 QDRANT_URL 에서는 errors 에 Qdrant 실패가 늘 섞여 exit 2 가 SQLCipher 단계와 무관하게 나왔다 — 테스트가 직접 띄운
 *     가짜 Qdrant HTTP(스냅샷 생성·목록 성공)로 SQLCipher 단계만 실패시켜 errors 1건 + exit 2 를 고정한다.
 *   - 키 불일치 등으로 SQLCipher 초기화가 실패하면 로컬 안전백업을 조용히 건너뛰지 않고 errors 에 남긴다(exit 2).
 *   - 원격 부분 실패 경로에서 safety-backups 추가 동기화까지 실패하면 원래 원인(검증 스냅샷 실패)과 함께 던진다.
 * 키는 테스트 전용 난수(출력 안 함), 네트워크·실제 원격 없음(가짜 Qdrant 는 127.0.0.1 임시 포트).
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";
import { FIXTURES, makeIsolatedProject, spawnEntry } from "./helpers/entrypoint-process.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-backup-stage-isolation-"));
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
/** VACUUM INTO 스테이징 디렉터리 접두사 (safetyService.withVerifiedSqlcipherSnapshot) */
const SNAPSHOT_STAGING_MARK = "zime-sqlcipher-snapshot-";

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * 가짜 Qdrant HTTP — 스냅샷 생성(POST)·목록(GET)만 성공으로 답한다 (통합 백업의 fetch 경로). 나머지는 404.
 * QdrantClient 호출(ensureCollection·getCollectionInfo)은 preload 스텁이 맡는다.
 *
 * @returns 서버와 base URL (호출자가 close)
 */
async function startFakeQdrant(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/collections/memories/snapshots" && req.method === "POST") {
      res.end(JSON.stringify({ result: { name: "zmfix2-fake.snapshot", creation_time: "2026-10-01T00:00:00", size: 1 } }));
    } else if (req.url === "/collections/memories/snapshots" && req.method === "GET") {
      res.end(JSON.stringify({ result: [] }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, url: `http://127.0.0.1:${port}` };
}

/**
 * 자동 백업 worker child 를 격리 프로젝트에서 실행하고 결과 마커를 읽는다.
 *
 * @param name - 시나리오 디렉터리 이름
 * @param qdrantUrl - worker 에 줄 QDRANT_URL
 * @param opts.failIntegrity - 스냅샷 integrity_check 실패 주입 여부
 * @param opts.prepare - 실행 전 데이터 디렉터리 준비 (secrets.db 경로를 받는다)
 */
async function runWorker(
  name: string,
  qdrantUrl: string,
  opts: { failIntegrity?: boolean; prepare?: (dbPath: string) => void } = {},
): Promise<{ code: number | null; summary: { errors: string[] } | null; safetyDir: string; diagnostics: string }> {
  const root = path.join(tmpRoot, name);
  const proj = makeIsolatedProject(root);
  const safetyDir = path.join(root, "safety-backups");
  const dbPath = path.join(root, "data", "secrets.db");
  opts.prepare?.(dbPath);
  const worker = spawnEntry(
    proj,
    ["src/cli/autoBackupWorker.ts", "auto-scheduled"],
    {
      HOME: path.join(root, "home"),
      ZIME_ENCRYPTION_KEY: testKey,
      SQLCIPHER_DB_PATH: dbPath,
      ZIME_SAFETY_BACKUP_DIR: safetyDir,
      QDRANT_URL: qdrantUrl,
      EMBEDDING_PROVIDER: "off",
      ...(opts.failIntegrity ? { ZM_TEST_FAIL_INTEGRITY_MATCH: SNAPSHOT_STAGING_MARK } : {}),
    },
    [FIXTURES.qdrantClientStub, ...(opts.failIntegrity ? [FIXTURES.failSqlcipherIntegrity] : [])],
  );
  const { code } = await worker.waitClose(90_000);
  const marker = worker
    .stdout()
    .split("\n")
    .find((line) => line.startsWith("AUTO_BACKUP_RESULT="));
  return {
    code,
    summary: marker ? (JSON.parse(marker.slice("AUTO_BACKUP_RESULT=".length)) as { errors: string[] }) : null,
    safetyDir,
    diagnostics: `stdout:\n${worker.stdout()}\nstderr:\n${worker.stderr().slice(-4_000)}`,
  };
}

test("자동 백업 worker: Qdrant 단계가 성공해도 SQLCipher 단계만 실패하면 errors 1건 + exit 2 다 (K1 — 종료 코드가 단계 오류를 센다)", async (t) => {
  const qdrant = await startFakeQdrant();
  t.after(() => new Promise<void>((resolve) => qdrant.server.close(() => resolve())));
  const r = await runWorker("worker-k1", qdrant.url, { failIntegrity: true });
  assert.equal(r.code, 2, `SQLCipher 단계 실패만으로도 부분 실패(2)여야 한다\n${r.diagnostics}`);
  assert.ok(r.summary, `결과 마커가 있어야 한다\n${r.diagnostics}`);
  assert.equal(r.summary.errors.length, 1, `Qdrant 단계는 성공 — 오류는 SQLCipher 단계 1건뿐이어야 한다: ${JSON.stringify(r.summary.errors)}`);
  assert.match(r.summary.errors[0], /SQLCipher 로컬 안전백업 실패: .*SQLCipher 백업 검증 실패/);
});

test("자동 백업 worker: SQLCipher 초기화가 실패하면(키 불일치) 안전백업을 조용히 건너뛰지 않고 errors 에 남긴다 — exit 2", async (t) => {
  const qdrant = await startFakeQdrant();
  t.after(() => new Promise<void>((resolve) => qdrant.server.close(() => resolve())));
  const r = await runWorker("worker-initfail", qdrant.url, {
    prepare: (dbPath) => {
      mkdirSync(path.dirname(dbPath), { recursive: true });
      const other = new Database(dbPath); // 다른 키로 만든 DB — worker 의 키로는 초기화가 실패한다
      try {
        other.pragma(`key = "x'${randomBytes(32).toString("hex")}'"`);
        other.exec("CREATE TABLE secrets (id TEXT PRIMARY KEY)");
      } finally {
        other.close();
      }
    },
  });
  assert.equal(r.code, 2, `초기화 실패는 조용한 exit 0 이 아니라 부분 실패(2)여야 한다\n${r.diagnostics}`);
  assert.ok(r.summary, `결과 마커가 있어야 한다\n${r.diagnostics}`);
  assert.deepEqual(r.summary.errors, ["SQLCipher 초기화 실패 — 로컬 안전백업 생략"]);
  assert.equal(existsSync(r.safetyDir) ? readdirSync(r.safetyDir).filter((f) => f.endsWith(".db")).length : 0, 0);
});

test("자동 백업 worker: 로컬 SQLCipher 안전백업 검증 실패는 부분 실패(exit 2)로 기록되고 통합 백업은 계속된다 (RF12)", async () => {
  const root = path.join(tmpRoot, "worker");
  const proj = makeIsolatedProject(root);
  const safetyDir = path.join(root, "safety-backups");
  const worker = spawnEntry(
    proj,
    ["src/cli/autoBackupWorker.ts", "auto-scheduled"],
    {
      HOME: path.join(root, "home"),
      ZIME_ENCRYPTION_KEY: testKey,
      SQLCIPHER_DB_PATH: path.join(root, "data", "secrets.db"),
      ZIME_SAFETY_BACKUP_DIR: safetyDir,
      // 닫힌 로컬 포트 — fetch 경로(스냅샷 생성·목록)는 즉시 연결 거부로 실패해 통합 백업 오류로 집계된다
      QDRANT_URL: "http://127.0.0.1:1",
      EMBEDDING_PROVIDER: "off",
      ZM_TEST_FAIL_INTEGRITY_MATCH: SNAPSHOT_STAGING_MARK,
    },
    [FIXTURES.qdrantClientStub, FIXTURES.failSqlcipherIntegrity],
  );
  const { code } = await worker.waitClose(90_000);
  const diagnostics = `stdout:\n${worker.stdout()}\nstderr:\n${worker.stderr().slice(-4_000)}`;

  assert.equal(code, 2, `단계 실패는 치명적 실패(1)가 아니라 부분 실패(2)여야 한다\n${diagnostics}`);
  const marker = worker
    .stdout()
    .split("\n")
    .find((line) => line.startsWith("AUTO_BACKUP_RESULT="));
  assert.ok(marker, `통합 백업 결과 마커가 있어야 한다\n${diagnostics}`);
  const summary = JSON.parse(marker.slice("AUTO_BACKUP_RESULT=".length)) as { errors: string[] };
  assert.match(summary.errors[0] ?? "", /SQLCipher 로컬 안전백업 실패: .*SQLCipher 백업 검증 실패/);
  assert.ok(
    summary.errors.some((e) => e.startsWith("Qdrant 백업 실패")),
    `SQLCipher 단계 뒤 통합 백업(Qdrant 단계)이 실행돼야 한다: ${JSON.stringify(summary.errors)}`,
  );
  assert.deepEqual(
    readdirSync(safetyDir).filter((f) => f.endsWith(".db") || f.includes(".partial-")),
    [],
    "검증에 실패한 안전백업 파일을 남기면 안 된다",
  );
});

/**
 * 인자를 탭으로 이어 호출 로그에 남기는 가짜 명령 스크립트 (remote-backup-no-env.test.ts 와 같은 형식).
 * ZM_FAKE_FAIL_ARG 가 비어 있지 않으면 그 문자열을 포함한 인자가 있는 호출만 기록 뒤 exit 1 로 실패한다.
 *
 * @param name - 기록할 명령 이름
 */
function fakeScript(name: string): string {
  return [
    "#!/bin/sh",
    `printf '%s' '${name}' >> "$ZM_FAKE_LOG"`,
    'for a in "$@"; do printf \'\\t%s\' "$a" >> "$ZM_FAKE_LOG"; done',
    "printf '\\n' >> \"$ZM_FAKE_LOG\"",
    'if [ -n "$ZM_FAKE_FAIL_ARG" ]; then for a in "$@"; do case "$a" in *"$ZM_FAKE_FAIL_ARG"*) exit 1 ;; esac; done; fi',
    "exit 0",
    "",
  ].join("\n");
}

test("원격 백업: current/ 검증 스냅샷이 실패해도 safety-backups 는 새 파일만 추가하고 부분 실패로 throw 한다 (RF12)", async (t) => {
  const root = path.join(tmpRoot, "remote");
  const fakeBin = path.join(root, "bin");
  const fakeLog = path.join(root, "calls.log");
  const dbPath = path.join(root, "data", "secrets.db");
  const safetyDir = path.join(root, "safety-backups");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(safetyDir, { recursive: true });
  writeFileSync(path.join(safetyDir, "secrets_pre-delete_2026-01-01T00-00-00.db"), "earlier-safety-backup", { mode: 0o600 });
  for (const name of ["ssh", "rsync", "scp"]) {
    writeFileSync(path.join(fakeBin, name), fakeScript(name));
    chmodSync(path.join(fakeBin, name), 0o755);
  }
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.ZM_FAKE_LOG = fakeLog;
  process.env.SSH_BACKUP_HOST = "zm-fake-host";
  process.env.SSH_BACKUP_PATH = "/remote/zm-backup";
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;

  const sqlcipher = await import("../src/services/sqlcipherService.js");
  const { backupToRemote } = await import("../src/services/backupService.js");
  await sqlcipher.initSqlcipher();
  t.after(() => sqlcipher.closeSqlcipher());
  sqlcipher.saveSecret({ name: "rf12-remote", value: "rf12-remote-value", secretType: "token" });

  /** 가짜 명령 호출 기록을 [명령, ...인자] 목록으로 읽고 비운다 */
  const takeCalls = (): string[][] => {
    const calls = readFileSync(fakeLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t"));
    writeFileSync(fakeLog, "");
    return calls;
  };
  const safetySyncOf = (calls: string[][]): string[][] =>
    calls.filter(([cmd, ...args]) => cmd === "rsync" && args[args.length - 1] === "zm-fake-host:/remote/zm-backup/safety-backups/");

  // 1) 검증 실패 — 스냅샷 스테이징 연결의 integrity_check 만 손상으로 보고한다 (라이브 DB 연결은 그대로)
  const originalPragma = Database.prototype.pragma;
  const pragmaMock = t.mock.method(
    Database.prototype,
    "pragma",
    function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      if (/^\s*integrity_check\b/i.test(source) && this.name.includes(SNAPSHOT_STAGING_MARK)) {
        return "*** in database main *** Page 2: simulated corruption";
      }
      return originalPragma.call(this, source, options);
    },
  );
  writeFileSync(fakeLog, "");
  await assert.rejects(backupToRemote(), /current\/ 검증 스냅샷 단계 실패.*SQLCipher 백업 검증 실패/);
  const failedRun = takeCalls();

  // 1-b) 같은 실패 경로에서 safety-backups 추가 동기화까지 실패해도 원래 원인(검증 스냅샷 실패)이 오류에 남아야 한다
  process.env.ZM_FAKE_FAIL_ARG = "safety-backups/";
  try {
    await assert.rejects(
      backupToRemote(),
      (err: unknown) =>
        err instanceof Error &&
        /current\/ 검증 스냅샷 단계 실패.*SQLCipher 백업 검증 실패/.test(err.message) &&
        /safety-backups 추가 동기화도 실패/.test(err.message),
      "두 원인을 함께 담아야 한다",
    );
  } finally {
    delete process.env.ZM_FAKE_FAIL_ARG;
  }
  takeCalls();
  const safetySync = safetySyncOf(failedRun);
  assert.equal(safetySync.length, 1, `검증 실패와 무관하게 safety-backups 동기화는 해야 한다: ${JSON.stringify(failedRun)}`);
  assert.equal(safetySync[0].includes("--delete"), false, "로컬 상태가 의심스러운 실행에서는 원격 안전백업을 지우면 안 된다");
  assert.equal(safetySync[0].includes("--ignore-existing"), true, "같은 이름의 원격 안전백업을 덮어쓰면 안 된다 (새 파일만 추가)");
  assert.equal(
    failedRun.some(([cmd, ...args]) => cmd === "rsync" && args[args.length - 1].endsWith("/current/")),
    false,
    "검증 안 된 스냅샷을 current/ 로 보내면 안 된다",
  );
  assert.equal(
    failedRun.some(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.includes("/snapshots/"))),
    false,
    "current/ 가 갱신되지 않았으므로 원격 타임스탬프 스냅샷·프루닝을 하면 안 된다",
  );

  // 2) current/ 전송 뒤 권한 고정(chmod 600)이 실패해도 같은 단계 실패다 — 성공으로 세고 원격 스냅샷으로 넘어가면 안 된다
  pragmaMock.mock.restore();
  process.env.ZM_FAKE_FAIL_ARG = "chmod 600";
  try {
    await assert.rejects(backupToRemote(), /current\/ 검증 스냅샷 단계 실패/);
  } finally {
    delete process.env.ZM_FAKE_FAIL_ARG;
  }
  const chmodFailedRun = takeCalls();
  assert.equal(safetySyncOf(chmodFailedRun).length, 1, `safety-backups 동기화는 해야 한다: ${JSON.stringify(chmodFailedRun)}`);
  assert.equal(safetySyncOf(chmodFailedRun)[0].includes("--delete"), false, "단계 실패 실행은 원격 안전백업을 지우면 안 된다");
  assert.equal(safetySyncOf(chmodFailedRun)[0].includes("--ignore-existing"), true, "단계 실패 실행은 새 파일만 추가한다");
  assert.equal(
    chmodFailedRun.some(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.includes("/snapshots/"))),
    false,
    "chmod 실패 뒤 원격 타임스탬프 스냅샷·프루닝을 하면 안 된다",
  );

  // 3) 대조 — 검증이 정상이면 기존처럼 current/ 전송 + safety-backups --delete 미러링 + 원격 스냅샷
  const result = await backupToRemote();
  assert.match(result.snapshotName, /^secrets_.+\.db$/);
  assert.equal(result.safetyBackupsSynced, true);
  const okRun = takeCalls();
  assert.equal(safetySyncOf(okRun).length, 1);
  assert.equal(safetySyncOf(okRun)[0].includes("--delete"), true, "정상 실행은 로컬 prune 을 원격에 반영(--delete)한다");
  assert.equal(safetySyncOf(okRun)[0].includes("--ignore-existing"), false, "정상 실행은 기존 미러링 동작 그대로다");
  assert.ok(okRun.some(([cmd, ...args]) => cmd === "rsync" && args[args.length - 1].endsWith("/current/")));
});
