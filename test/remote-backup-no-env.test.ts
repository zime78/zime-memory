/**
 * S1 + D5 + RF3 — SSH 원격 백업 전송 인자·잔존 .env 정리 회귀 테스트
 *
 * S1 결함: backupToRemote 가 secrets.db 와 함께 프로젝트 루트 `.env`(ZIME_ENCRYPTION_KEY 포함)를
 *   같은 원격 current/ 로 rsync 해, 백업지 1곳만 유출돼도 암호문과 키가 함께 새어 나갔다.
 *   (scripts/ssh-backup.sh 는 2026-06-11 P0-2 에서 이미 .env 를 뺐지만 TS 경로가 남아 있었다.)
 * D5 결함: 전송 대상이 main DB 파일 자체라 WAL 에만 있는 커밋이 원격 백업에서 빠졌다.
 * RF3 결함: 전송에서 .env 를 뺀 것만으로는 옛 빌드가 이미 올린 원격 `current/.env` 가 계속 남는다 —
 *   scripts/ssh-backup.sh 는 매번 `rm -f …/current/.env` 로 지우는데 TS 경로는 지우지 않았다.
 *
 * 검증 방법:
 *   - PATH 맨 앞에 가짜 ssh·rsync·scp 를 두고 인자만 기록한다 (네트워크·실제 원격 없음).
 *     가짜 rsync 는 current/ 로 가는 `.db` 원본만 캡처 디렉터리에 복사한다 — `.env` 내용은 절대 읽거나 복사하지 않는다.
 *     가짜 ssh 는 ZM_FAKE_SSH_FAIL_PATTERN 이 원격 명령에 들어 있으면 실패(exit 1)한다 — 정리 실패 주입용.
 *   - 프로젝트 루트에 `.env` 가 없을 때만(격리 사본·CI) 비밀값 없는 자리표시자를 배타 생성(wx)하고 끝나면 지운다.
 *     이미 있으면(개발 체크아웃) 파일을 열지도 건드리지도 않는다 — 존재만으로 옛 코드가 인자에 넣던 조건이 성립한다.
 *   - 실제 SQLCipher DB(테스트 전용 난수 키)에 WAL 에만 있는 커밋을 만든 뒤, 캡처한 전송본을 같은 키로 열어 확인한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3-multiple-ciphers";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-remote-backup-"));
const fakeBin = path.join(tmpRoot, "bin");
const captureDir = path.join(tmpRoot, "capture");
const fakeLog = path.join(tmpRoot, "calls.log");
const dbPath = path.join(tmpRoot, "data", "secrets.db");
const safetyDir = path.join(tmpRoot, "safety-backups");
/** 테스트 전용 난수 키 — 출력하지 않는다 */
const testKey = randomBytes(32).toString("hex");
const SECRET_COUNT = 7;
const HOST = "zm-fake-host";
const REMOTE_PATH = "/remote/zm-backup";
/** 잔존 원격 .env 정리 명령 — scripts/ssh-backup.sh 와 같은 대상, `--` 로 옵션 해석 차단 */
const CLEANUP_COMMAND = `rm -f -- ${REMOTE_PATH}/current/.env`;
/** backupService.ts 의 getProjectRoot() 와 같은 위치 (src/services/../..) */
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const projectEnvPath = path.join(projectRoot, ".env");
let createdPlaceholderEnv = false;

let sqlcipher: typeof import("../src/services/sqlcipherService.js");
let backupToRemote: typeof import("../src/services/backupService.js").backupToRemote;
/** 성공 경로 1회 실행 결과 (before 에서 채운다) */
let result: Awaited<ReturnType<typeof backupToRemote>>;
/** 성공 경로 1회 실행의 가짜 명령 호출 기록 — [명령, ...인자] */
let calls: string[][] = [];
/** 전제 확인: main 파일만 복사했을 때 보이는 행 수 (WAL 커밋이 빠져 SECRET_COUNT 가 아니어야 한다) */
let rawRows = -1;

/**
 * 인자를 탭으로 이어 호출 로그에 남기는 가짜 명령 스크립트 본문을 만든다.
 *
 * @param name - 기록할 명령 이름
 * @param extra - 기록 뒤 실행할 추가 sh 코드
 */
function fakeScript(name: string, extra = ""): string {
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

/** 가짜 rsync: 목적지가 current/ 이면 `.db` 원본만 캡처 디렉터리에 복사 (.env 등은 기록만) */
const RSYNC_CAPTURE = [
  'last=""; for a in "$@"; do last="$a"; done',
  'case "$last" in',
  "  *current/)",
  '    for a in "$@"; do',
  '      [ "$a" = "$last" ] && continue',
  '      case "$a" in -*) continue ;; *.db) cp "$a" "$ZM_CAPTURE_DIR/" ;; esac',
  "    done ;;",
  "esac",
].join("\n");

/** 가짜 ssh: 원격 명령에 ZM_FAKE_SSH_FAIL_PATTERN 이 있으면 원격 rm 권한 오류처럼 실패한다 (비어 있으면 항상 성공) */
const SSH_FAIL_INJECT = [
  'if [ -n "$ZM_FAKE_SSH_FAIL_PATTERN" ]; then',
  '  case "$*" in *"$ZM_FAKE_SSH_FAIL_PATTERN"*) echo "rm: cannot remove: Permission denied" >&2; exit 1 ;; esac',
  "fi",
].join("\n");

/** 호출 로그를 [명령, ...인자] 목록으로 읽는다 */
function readCalls(): string[][] {
  if (!existsSync(fakeLog)) return [];
  return readFileSync(fakeLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
}

/** 원격 current/ 로 가는 rsync 호출인지 */
function isCurrentSync([cmd, ...args]: string[]): boolean {
  return cmd === "rsync" && args[args.length - 1] === `${HOST}:${REMOTE_PATH}/current/`;
}

before(async () => {
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(captureDir, { recursive: true });
  mkdirSync(safetyDir, { recursive: true });
  for (const [name, extra] of [["ssh", SSH_FAIL_INJECT], ["rsync", RSYNC_CAPTURE], ["scp", ""]] as const) {
    const p = path.join(fakeBin, name);
    writeFileSync(p, fakeScript(name, extra));
    chmodSync(p, 0o755);
  }
  if (!existsSync(projectEnvPath)) {
    writeFileSync(projectEnvPath, "# zime-memory 테스트 자리표시자 (remote-backup-no-env.test.ts 가 생성·삭제) — 비밀값 없음\n", {
      flag: "wx",
      mode: 0o600,
    });
    createdPlaceholderEnv = true;
  }

  process.env.PATH = `${fakeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.ZM_FAKE_LOG = fakeLog;
  process.env.ZM_CAPTURE_DIR = captureDir;
  process.env.ZM_FAKE_SSH_FAIL_PATTERN = "";
  process.env.SSH_BACKUP_HOST = HOST;
  process.env.SSH_BACKUP_PATH = REMOTE_PATH;
  process.env.SQLCIPHER_DB_PATH = dbPath;
  process.env.ZIME_ENCRYPTION_KEY = testKey;
  process.env.ZIME_SAFETY_BACKUP_DIR = safetyDir;

  sqlcipher = await import("../src/services/sqlcipherService.js");
  ({ backupToRemote } = await import("../src/services/backupService.js"));
  await sqlcipher.initSqlcipher();
  for (let i = 0; i < SECRET_COUNT; i += 1) {
    sqlcipher.saveSecret({ name: `b1-remote-${i}`, value: `b1-remote-value-${i}`, secretType: "token" });
  }
  // 전제: 커밋이 WAL 에만 있다 — main 파일만 복사하면 행을 잃는다 (D5 재현)
  assert.ok(statSync(`${dbPath}-wal`).size > 0, "WAL 에 커밋이 쌓여 있어야 한다");
  const rawCopy = path.join(tmpRoot, "raw-main-copy.db");
  copyFileSync(dbPath, rawCopy);
  const raw = new Database(rawCopy, { readonly: true });
  raw.pragma(`key = "x'${testKey}'"`);
  try {
    rawRows = (raw.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt;
  } catch {
    rawRows = -1; /* 테이블 자체가 WAL 에만 있으면 조회가 실패한다 */
  } finally {
    raw.close();
  }

  result = await backupToRemote();
  calls = readCalls();
});

after(() => {
  try {
    sqlcipher?.closeSqlcipher();
  } catch {
    /* 이미 닫혔으면 무시 */
  }
  if (createdPlaceholderEnv) {
    try {
      unlinkSync(projectEnvPath);
    } catch {
      /* 이미 지워졌으면 무시 */
    }
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("S1·D5: .env 는 어떤 전송(rsync·scp) 소스에도 없고, WAL 커밋이 포함된 검증 스냅샷만 보낸다", () => {
  assert.notEqual(rawRows, SECRET_COUNT, "main 파일만으로는 WAL 커밋이 보이면 안 된다(전제 확인)");
  assert.match(result.snapshotName, /^secrets_.+\.db$/);

  for (const [cmd, ...args] of calls.filter(([c]) => c === "rsync" || c === "scp")) {
    const envArgs = args.filter((a) => a.includes(".env"));
    assert.deepEqual(envArgs, [], `${cmd} 전송 인자에 .env 가 있으면 안 된다 (S1)`);
  }
  for (const [, ...args] of calls.filter(([c]) => c === "ssh")) {
    for (const a of args.filter((x) => x.includes(".env"))) {
      assert.equal(a, CLEANUP_COMMAND, "ssh 에서 .env 는 잔존 원격 사본 삭제 명령에만 나온다 (전송·읽기 금지)");
    }
  }

  const currentSync = calls.filter(isCurrentSync);
  assert.equal(currentSync.length, 1, "current/ 전송은 1회");
  const sources = currentSync[0].slice(1, -1).filter((a) => !a.startsWith("-"));
  assert.equal(sources.length, 1, `current/ 로는 DB 스냅샷 하나만 보낸다: ${sources.join(", ")}`);
  assert.equal(path.basename(sources[0]), "secrets.db", "원격 cp 가 current/secrets.db 를 기대한다");
  assert.notEqual(path.resolve(sources[0]), path.resolve(dbPath), "라이브 main 파일이 아니라 스냅샷을 보내야 한다 (D5)");

  const captured = path.join(captureDir, "secrets.db");
  assert.ok(existsSync(captured), `전송본 캡처 실패: ${readdirSync(captureDir).join(", ")}`);
  const copy = new Database(captured, { readonly: true });
  try {
    copy.pragma(`key = "x'${testKey}'"`);
    assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
    const cnt = (copy.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number }).cnt;
    assert.equal(cnt, SECRET_COUNT, "WAL 에만 있던 커밋까지 전송본에 있어야 한다 (D5)");
  } finally {
    copy.close();
  }
  assert.equal(readFileSync(captured).includes("b1-remote-value-"), false, "전송본은 암호화돼 있어야 한다");
  assert.equal(result.dbSize, statSync(captured).size, "dbSize 는 실제로 보낸 스냅샷 크기");
});

test("RF3: 옛 빌드가 남긴 원격 current/.env 정리 명령을 정확히 1회, mkdir 와 같은 ssh 형태로 전송 전에 보낸다", () => {
  const cleanup = calls.filter(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.includes(".env")));
  assert.equal(cleanup.length, 1, `원격 .env 정리 ssh 호출은 정확히 1회여야 한다: ${JSON.stringify(cleanup)}`);
  assert.deepEqual(cleanup[0], ["ssh", HOST, CLEANUP_COMMAND], "scripts/ssh-backup.sh 와 같은 current/.env 대상(`--` 포함)");

  const mkdirIndex = calls.findIndex(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.startsWith("mkdir -p ")));
  assert.ok(mkdirIndex >= 0, "원격 디렉터리 생성 호출이 있어야 한다");
  assert.deepEqual(
    cleanup[0].slice(0, -1),
    calls[mkdirIndex].slice(0, -1),
    "정리 호출은 기존 원격 명령과 같은 host·옵션으로 보낸다",
  );
  const cleanupIndex = calls.indexOf(cleanup[0]);
  const syncIndex = calls.findIndex(isCurrentSync);
  assert.ok(mkdirIndex < cleanupIndex && cleanupIndex < syncIndex, `순서: mkdir(${mkdirIndex}) < 정리(${cleanupIndex}) < current/ 전송(${syncIndex})`);
});

test("RF3: 원격 current/.env 를 지우지 못하면 백업은 실패하고 스냅샷을 전송·보관하지 않는다 (fail-closed)", async () => {
  const { classifyConnectionError } = await import("../src/cli/exitCodes.js");
  writeFileSync(fakeLog, "");
  rmSync(path.join(captureDir, "secrets.db"), { force: true });
  process.env.ZM_FAKE_SSH_FAIL_PATTERN = "current/.env";
  try {
    let thrown: unknown;
    await assert.rejects(
      backupToRemote().catch((err: unknown) => {
        thrown = err;
        throw err;
      }),
      /current\/\.env/,
      "정리 실패를 삼키고 백업을 성공으로 끝내면 안 된다",
    );
    assert.equal(classifyConnectionError(thrown), false, "권한 오류는 연결 실패(exit 3)로 분류되면 안 된다 — 메시지에 연결 키워드 금지");
    // rm -f 실패 원인은 권한·읽기 전용 FS·전송 오류라 파일 잔존을 단정할 수 없다 — "남아 있을 수 있다" 로 안내한다 (RF3 critic)
    assert.match(String((thrown as Error).message), /남아 있을 수 있으니 원격에서 직접 확인·삭제/);
  } finally {
    process.env.ZM_FAKE_SSH_FAIL_PATTERN = "";
  }
  const failedCalls = readCalls();
  assert.equal(failedCalls.filter(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.includes(".env"))).length, 1, "정리는 1회 시도");
  assert.equal(failedCalls.filter(isCurrentSync).length, 0, "정리에 실패하면 current/ 로 스냅샷을 보내지 않는다");
  // 병합 규칙(RF3 ↔ RF12): 정리 실패는 "부분 실패 후 safety-backups 계속" 보다 우선한다 — 어떤 전송도 없어야 한다 (M14)
  assert.deepEqual(
    failedCalls.filter(([cmd]) => cmd === "rsync" || cmd === "scp"),
    [],
    "정리 실패면 safety-backups 를 포함해 어떤 전송(rsync·scp)도 하지 않는다",
  );
  assert.equal(
    failedCalls.some(([cmd, ...args]) => cmd === "ssh" && args.some((a) => a.includes("/snapshots/"))),
    false,
    "정리에 실패하면 원격 타임스탬프 스냅샷도 만들지 않는다",
  );
  assert.equal(existsSync(path.join(captureDir, "secrets.db")), false, "전송본이 없어야 한다");
});
