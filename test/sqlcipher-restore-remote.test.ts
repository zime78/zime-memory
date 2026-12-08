/**
 * G7·G4-R1·RF6 — backupService.restoreFromRemote (TS 원격 복원, 현재 호출자 없음)도 스크립트와 같은 안전 경로를 탄다.
 *
 * 결함(후보): 복원 전 백업을 main 원본 복사로 만들고(WAL 커밋 누락), `rsync -az` 로 원격 스냅샷을 라이브 dbPath 위에 바로
 * 받아 옛 -wal·-shm 을 남겼다(다음 open 이 stale WAL 재생). quick-check 로 전송을 건너뛸 수도 있었다.
 *
 * 검증 (가짜 ssh·rsync — 인자 기록 + snapshots/ 원본을 ZM_REMOTE_SNAPSHOTS 에서 복사, 실제 원격 없음):
 *   - rsync 는 -I 로 스테이징에만 받고 라이브 dbPath 로 직접 받지 않는다
 *   - 결과 DB 는 원격 스냅샷 내용 그대로·integrity ok, 복원 전 스냅샷(secrets_pre-remote-restore_*)은 WAL 커밋 포함
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { installFakeDocker, makeUncleanDb, makeVacuumBackup, openKeyed, probeCopy } from "./support/sqlcipherRestoreFixtures.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-g7-remote-"));
const dbPath = path.join(tmpRoot, "data", "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
const fakeBin = path.join(tmpRoot, "bin");
const remoteSnapshots = path.join(tmpRoot, "remote-snapshots");
const callLog = path.join(tmpRoot, "calls.log");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const SNAPSHOT = "secrets_2026-01-01T00-00-00.db";

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let backup: typeof import("../src/services/backupService.js");

/**
 * 인자를 탭으로 이어 기록하는 가짜 명령 스크립트 본문.
 *
 * @param name - 기록할 명령 이름
 * @param extra - 기록 뒤 실행할 sh 코드
 */
function fake(name: string, extra = ""): string {
  return [
    "#!/bin/sh",
    `printf '%s' '${name}' >> "$ZM_FAKE_LOG"`,
    'for a in "$@"; do printf \'\\t%s\' "$a" >> "$ZM_FAKE_LOG"; done',
    "printf '\\n' >> \"$ZM_FAKE_LOG\"",
    extra,
    "exit 0",
    "",
  ].join("\n");
}

before(async () => {
  for (const d of [fakeBin, safetyDir, remoteSnapshots]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(fakeBin, "ssh"), fake("ssh"));
  writeFileSync(
    path.join(fakeBin, "rsync"),
    fake(
      "rsync",
      ['last=""; for a in "$@"; do last="$a"; done', 'for a in "$@"; do', '  case "$a" in *:*/snapshots/*) cp "$ZM_REMOTE_SNAPSHOTS/${a##*/}" "$last" ;; esac', "done"].join("\n"),
    ),
  );
  for (const n of ["ssh", "rsync"]) chmodSync(path.join(fakeBin, n), 0o755);
  installFakeDocker(fakeBin); // 실제 Docker 대신 — 실행 중 컨테이너 없음(OD1 가드 통과)
  process.env.ZM_FAKE_DOCKER_PS = "";
  writeFileSync(callLog, "");
  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.ZM_FAKE_LOG = callLog;
  process.env.ZM_REMOTE_SNAPSHOTS = remoteSnapshots;
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;
  process.env.SSH_BACKUP_HOST = "zm-fake-host";
  process.env.SSH_BACKUP_PATH = "/remote/zm-backup";
  sqlcipher = await import("../src/services/sqlcipherService.js");
  backup = await import("../src/services/backupService.js");
});

after(() => {
  sqlcipher.closeSqlcipher();
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("restoreFromRemote: -I 로 스테이징에만 받고, stale WAL 이 남은 DB 를 원격 스냅샷 내용으로 교체하며 WAL 포함 복원 전 스냅샷을 남긴다", async () => {
  makeUncleanDb(dbPath, testKey, { checkpointRows: 30, walRows: 3, prefix: "live" });
  makeVacuumBackup(path.join(remoteSnapshots, SNAPSHOT), testKey, 3, "remote");

  const result = await backup.restoreFromRemote(SNAPSHOT);
  assert.equal(result.restoredFrom, SNAPSHOT);
  assert.match(String(result.localBackup), /^secrets_pre-remote-restore_/);

  const rsyncCalls = readFileSync(callLog, "utf8").split("\n").filter((l) => l.startsWith("rsync\t")).map((l) => l.split("\t"));
  assert.equal(rsyncCalls.length, 1);
  const [, flags, source, dest] = rsyncCalls[0];
  assert.match(flags, /^-[A-Za-z]*I[A-Za-z]*$/, `quick-check 로 건너뛰지 않게 -I 가 있어야 한다: ${flags}`);
  assert.equal(source, `zm-fake-host:/remote/zm-backup/snapshots/${SNAPSHOT}`);
  assert.notEqual(path.resolve(dest), dbPath, "원격 스냅샷을 라이브 DB 위로 직접 받으면 안 된다");

  sqlcipher.closeSqlcipher();
  const now = probeCopy(dbPath, testKey);
  assert.equal(now.integrity, "ok", JSON.stringify(now));
  assert.deepEqual(now.names, ["remote-0", "remote-1", "remote-2"]);

  const pre = readdirSync(safetyDir).filter((f) => f.startsWith("secrets_pre-remote-restore_"));
  assert.equal(pre.length, 1);
  const conn = openKeyed(path.join(safetyDir, pre[0]), testKey, true);
  try {
    assert.equal(conn.pragma("integrity_check", { simple: true }), "ok");
    assert.equal((conn.prepare("SELECT COUNT(*) AS n FROM secrets").get() as { n: number }).n, 33, "WAL 커밋까지 있어야 한다");
  } finally {
    conn.close();
  }
});
