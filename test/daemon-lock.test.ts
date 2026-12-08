/**
 * P2-11 ② — daemonLock 좀비 락 회수 / atomic create 경합 테스트.
 *
 * launchd/cron/수동 실행이 겹칠 때 daemon 이 두 개 이상 떠서 큐 worker race 가
 * 발생하는 것을 막는 `~/.zime-memory/daemon.lock` 의 안전성을 검증한다.
 *
 * 격리: HOME 을 임시 디렉토리로 오버라이드한다. getLockPath() 가 매 호출
 * os.homedir() 를 평가하고, POSIX 에서 homedir() 는 $HOME 환경변수를 호출 시점에
 * 읽으므로 런타임 오버라이드가 유효하다 — 실제 ~/.zime-memory/daemon.lock 은 침범하지 않는다.
 *
 * 검증 범위:
 *   1. readLockFile — 미존재/깨진 JSON/타입 불일치 → null, 정상 포맷 → {pid, ts}
 *   2. 정상 획득/해제 — 자기 PID 기록, release 시 unlink
 *   3. 살아있는 보유자 → 획득 거부 + 기존 lock 보존
 *   4. 좀비 락(PID 비존재) → stale 회수 후 획득 성공
 *   5. 깨진 lock 파일 → stale 간주 후 획득 성공
 *   6. atomic create 경합(동시 5회) → 단일 승자
 *   7. release 안전 가드 — 타인 PID lock 미삭제 / lockHeld=false 시 no-op
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";

import * as daemonLock from "../src/services/daemonLock.js";

let tmpHome: string;
let origHome: string | undefined;
/** 오버라이드된 HOME 기준 lock 파일 경로 */
let lockPath: string;

before(async () => {
  tmpHome = await mkdtemp(path.join(tmpdir(), "zime-daemon-lock-test-"));
  origHome = process.env.HOME;
  process.env.HOME = tmpHome;
  lockPath = path.join(tmpHome, ".zime-memory", "daemon.lock");
  await mkdir(path.dirname(lockPath), { recursive: true });
});

after(async () => {
  daemonLock._resetForTest();
  if (origHome === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = origHome;
  }
  if (tmpHome) {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

beforeEach(async () => {
  /* 각 테스트는 깨끗한 lock 상태(파일 없음 + lockHeld=false)에서 시작한다 */
  daemonLock._resetForTest();
  await rm(lockPath, { force: true });
});

/**
 * 이미 종료된(좀비) PID 를 확보한다.
 * 즉시 종료하는 자식 프로세스의 PID 는 spawnSync 반환 시점에 이미 reap 되어 있고,
 * OS 가 PID 를 순차 할당하므로 직후 재사용될 확률은 무시 가능하다.
 */
function getDeadPid(): number {
  const child = spawnSync("/bin/sh", ["-c", "exit 0"]);
  assert.ok(typeof child.pid === "number" && child.pid > 0, "자식 프로세스 PID 확보 실패");
  return child.pid;
}

/* ─── 1. readLockFile ─── */

test("readLockFile: 파일 없음 → null", async () => {
  assert.equal(await daemonLock.readLockFile(), null);
});

test("readLockFile: 깨진 JSON/타입 불일치 → null, 정상 포맷 → {pid, ts}", async () => {
  /* 깨진 JSON */
  await writeFile(lockPath, "{not-json", "utf-8");
  assert.equal(await daemonLock.readLockFile(), null);

  /* JSON 이지만 pid/ts 타입 불일치 */
  await writeFile(lockPath, JSON.stringify({ pid: "문자열", ts: 123 }), "utf-8");
  assert.equal(await daemonLock.readLockFile(), null);

  /* 정상 포맷 */
  await writeFile(
    lockPath,
    JSON.stringify({ pid: 1234, ts: "2026-06-11T00:00:00.000Z" }),
    "utf-8"
  );
  assert.deepEqual(await daemonLock.readLockFile(), {
    pid: 1234,
    ts: "2026-06-11T00:00:00.000Z",
  });
});

/* ─── 2. 정상 획득/해제 ─── */

test("acquire/release: 정상 획득 시 자기 PID 기록, 해제 시 unlink", async () => {
  assert.equal(await daemonLock.acquireDaemonLock(), true);

  const content = await daemonLock.readLockFile();
  assert.equal(content?.pid, process.pid);
  assert.ok(content?.ts); /* ISO timestamp 기록 확인 */

  await daemonLock.releaseDaemonLock();
  assert.equal(existsSync(lockPath), false);
});

/* ─── 3. 살아있는 보유자 ─── */

test("살아있는 보유자: 획득 거부 + 기존 lock 파일 보존", async () => {
  /* PID 1(launchd/init)은 항상 살아있다 — EPERM 도 '살아있음'으로 간주되는 경로 포함 */
  await writeFile(lockPath, JSON.stringify({ pid: 1, ts: new Date().toISOString() }), "utf-8");

  assert.equal(await daemonLock.acquireDaemonLock(), false);

  /* 기존 보유자의 lock 을 덮어쓰지 않아야 한다 */
  const content = await daemonLock.readLockFile();
  assert.equal(content?.pid, 1);
});

/* ─── 4. 좀비 락 회수 ─── */

test("좀비 락(PID 비존재): stale 회수 후 획득 성공", async () => {
  const deadPid = getDeadPid();
  await writeFile(
    lockPath,
    JSON.stringify({ pid: deadPid, ts: new Date().toISOString() }),
    "utf-8"
  );

  assert.equal(await daemonLock.acquireDaemonLock(), true);

  /* 좀비 lock 이 회수되고 자기 PID 로 교체된다 */
  const content = await daemonLock.readLockFile();
  assert.equal(content?.pid, process.pid);

  await daemonLock.releaseDaemonLock();
});

/* ─── 5. 깨진 lock 파일 ─── */

test("깨진 lock 파일: stale 간주 후 획득 성공", async () => {
  await writeFile(lockPath, "corrupted!!", "utf-8");

  assert.equal(await daemonLock.acquireDaemonLock(), true);
  assert.equal((await daemonLock.readLockFile())?.pid, process.pid);

  await daemonLock.releaseDaemonLock();
});

/* ─── 6. atomic create 경합 ─── */

test("atomic create 경합: 동시 5회 획득 시도 → 단일 승자", async () => {
  const results = await Promise.all(
    Array.from({ length: 5 }, () => daemonLock.acquireDaemonLock())
  );

  /* `flag: "wx"` atomic create 로 정확히 1개만 성공해야 한다 (double-trigger 방어) */
  assert.equal(results.filter((r) => r === true).length, 1);
  assert.equal(results.filter((r) => r === false).length, 4);
  assert.equal((await daemonLock.readLockFile())?.pid, process.pid);

  await daemonLock.releaseDaemonLock();
});

/* ─── 7. release 안전 가드 ─── */

test("release 안전 가드: lock 파일이 타인 PID 면 unlink 하지 않는다", async () => {
  assert.equal(await daemonLock.acquireDaemonLock(), true);

  /* 다른 daemon 이 stale 우회로 lock 을 다시 잡은 상황 재현 — 파일 내용이 타인 PID */
  await writeFile(lockPath, JSON.stringify({ pid: 1, ts: new Date().toISOString() }), "utf-8");

  await daemonLock.releaseDaemonLock();

  /* 타인의 lock 은 보존되어야 한다 */
  assert.equal(existsSync(lockPath), true);
  assert.equal((await daemonLock.readLockFile())?.pid, 1);
});

test("release: lock 을 잡지 않은 상태의 호출은 no-op (타 daemon lock 보존)", async () => {
  await writeFile(lockPath, JSON.stringify({ pid: 1, ts: new Date().toISOString() }), "utf-8");

  /* beforeEach 의 _resetForTest 로 lockHeld=false 인 상태 — 아무것도 지우지 않아야 한다 */
  await daemonLock.releaseDaemonLock();
  assert.equal(existsSync(lockPath), true);
});
