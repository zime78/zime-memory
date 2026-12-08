#!/usr/bin/env node
/**
 * Phase 4 — daemonLock 단위 테스트.
 *
 * 검증 항목:
 *   1. acquireDaemonLock 첫 호출 → true, lock 파일 생성
 *   2. 같은 PID 가 다시 시도 (lockHeld=true 상태에서 release 후 재획득) → true
 *   3. 다른 살아있는 PID 가 lock 보유 중 → 새 acquire 는 false
 *   4. 죽은 PID 가 적힌 stale lock → 새 acquire 가 덮어쓰기 성공
 *   5. release → 파일 삭제 + lockHeld 리셋
 *   6. readLockFile 파싱
 *
 * 실행: HOME=/tmp/zm-test-lock-home node scripts/test-daemon-lock.mjs
 */

import { rm, mkdir, writeFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const TMP_HOME = "/tmp/zm-test-lock-home";

async function reset() {
  if (existsSync(TMP_HOME)) await rm(TMP_HOME, { recursive: true, force: true });
  await mkdir(TMP_HOME, { recursive: true });
}

async function main() {
  /* HOME 을 임시 디렉토리로 강제 — homedir() 이 이를 따라간다 */
  process.env.HOME = TMP_HOME;
  /* lockStaleMs 를 짧게 설정해 stale 시나리오를 빠르게 검증 */
  process.env.ZIME_DAEMON_LOCK_STALE_MS = "100";
  await reset();

  const mod = await import(path.resolve("dist/services/daemonLock.js"));
  const lockPath = path.join(TMP_HOME, ".zime-memory", "daemon.lock");

  let passes = 0;
  let fails = 0;
  const assert = (cond, msg) => {
    if (cond) {
      passes++;
      process.stdout.write(`  PASS: ${msg}\n`);
    } else {
      fails++;
      process.stdout.write(`  FAIL: ${msg}\n`);
    }
  };

  /* 1. 첫 acquire — lock 파일 생성 + lock holder = 자기 PID */
  process.stdout.write("\n[1] acquireDaemonLock 첫 호출\n");
  const ok1 = await mod.acquireDaemonLock();
  assert(ok1 === true, "첫 호출은 true 반환");
  assert(existsSync(lockPath), "lock 파일이 디스크에 존재");
  const content1 = await mod.readLockFile();
  assert(content1 !== null, "readLockFile 가 메타 반환");
  assert(content1.pid === process.pid, "lock holder PID == 자기 PID");
  assert(typeof content1.ts === "string" && content1.ts.includes("T"), "ts 는 ISO 문자열");

  /* 2. 같은 프로세스가 release 후 재획득 */
  process.stdout.write("\n[2] release → 재획득\n");
  await mod.releaseDaemonLock();
  assert(!existsSync(lockPath), "release 후 lock 파일 삭제");
  const ok2 = await mod.acquireDaemonLock();
  assert(ok2 === true, "재획득 성공");
  await mod.releaseDaemonLock();
  mod._resetForTest();

  /* 3. 다른 살아있는 PID 가 lock 을 보유 중 — acquire 실패 */
  process.stdout.write("\n[3] 살아있는 다른 PID 가 lock 보유\n");
  /* 자기 자신의 부모 PID 는 거의 항상 살아있다 (npm/스크립트 실행자) */
  const aliveOtherPid = process.ppid;
  await writeFile(
    lockPath,
    JSON.stringify({ pid: aliveOtherPid, ts: new Date().toISOString() }),
    "utf-8"
  );
  const ok3 = await mod.acquireDaemonLock();
  assert(ok3 === false, "살아있는 다른 daemon 의 lock 이 있으면 false");
  assert(existsSync(lockPath), "기존 lock 파일은 보존됨");
  const content3 = await mod.readLockFile();
  assert(content3.pid === aliveOtherPid, "lock holder PID 변경되지 않음");
  mod._resetForTest();

  /* 4. 죽은 PID 가 적힌 stale lock → 덮어쓰기 성공 */
  process.stdout.write("\n[4] 죽은 PID stale lock 덮어쓰기\n");
  /* 매우 큰 PID — 시스템에 존재할 가능성 0 */
  const deadPid = 999_999_999;
  await writeFile(
    lockPath,
    JSON.stringify({ pid: deadPid, ts: new Date().toISOString() }),
    "utf-8"
  );
  /* mtime 이 stale 임계값(100ms) 초과하도록 대기 */
  await new Promise((r) => setTimeout(r, 200));
  const ok4 = await mod.acquireDaemonLock();
  assert(ok4 === true, "죽은 PID stale lock 은 덮어써서 acquire 성공");
  const content4 = await mod.readLockFile();
  assert(content4.pid === process.pid, "새 holder 는 자기 PID");
  await mod.releaseDaemonLock();
  mod._resetForTest();

  /* 5. release 가 다른 daemon 의 lock 을 지우지 않음 (안전 가드) */
  process.stdout.write("\n[5] release 안전 가드 — 자기 lock 만 unlink\n");
  await writeFile(
    lockPath,
    JSON.stringify({ pid: process.ppid, ts: new Date().toISOString() }),
    "utf-8"
  );
  /* lockHeld=false 인 상태에서 release 호출 → no-op */
  await mod.releaseDaemonLock();
  assert(existsSync(lockPath), "lockHeld=false 면 release 가 다른 lock 을 지우지 않음");

  /* clean up */
  await rm(TMP_HOME, { recursive: true, force: true });

  process.stdout.write(`\n결과: ${passes} passes, ${fails} fails\n`);
  if (fails > 0) process.exit(1);
}

main().catch((err) => {
  console.error("[test-daemon-lock] 실행 실패:", err);
  process.exit(1);
});
