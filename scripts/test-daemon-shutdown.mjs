#!/usr/bin/env node
/**
 * Phase 4 — graceful shutdown 핵심 시나리오 단위 테스트.
 *
 * 검증 항목:
 *   1. asyncSync.enabled 기본값 ON (env 미설정 시 true)
 *   2. ZIME_ASYNC_SYNC=false 시 escape hatch 동작 (false)
 *   3. ZIME_ASYNC_SYNC=0 시 escape hatch 동작 (false)
 *   4. ZIME_ASYNC_SYNC=true 시 true 유지
 *   5. shutdownTimeoutMs / lockStaleMs 신규 필드 존재
 *
 * 실행: node scripts/test-daemon-shutdown.mjs
 *
 * 본 테스트는 daemon 프로세스 전체를 띄우는 대신, config 모듈의 escape hatch
 * 분기 로직과 신규 필드 노출만을 검증한다. 실제 graceful shutdown 동작은 SIGTERM
 * 시나리오라 통합 테스트 (smoke-extended.sh) 영역.
 */

import { spawn } from "node:child_process";
import path from "node:path";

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

/**
 * 자식 Node 프로세스를 띄워 dist/config.js 의 값을 stdout 으로 직렬화한다.
 *
 * 이미 import 된 config 모듈은 module-level env 평가가 끝나 있으므로,
 * 환경변수 변경 시나리오를 검증하려면 자식 프로세스로 격리해야 한다.
 */
async function readConfigInChild(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `import('${path.resolve("dist/config.js")}').then(m => { process.stdout.write(JSON.stringify(m.config.asyncSync)); }).catch(e => { process.stderr.write(String(e)); process.exit(1); });`,
      ],
      {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`child exit=${code} stderr=${err}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error(`parse 실패 out=${out}`));
      }
    });
  });
}

async function main() {
  /* 1. env 미설정 → enabled=true (Phase 4 기본 ON) */
  process.stdout.write("\n[1] ZIME_ASYNC_SYNC 미설정 → 기본 ON\n");
  const cfg1 = await readConfigInChild({ ZIME_ASYNC_SYNC: undefined });
  /* spawn 의 env 에서 undefined 키는 부모로부터 상속될 수 있으므로 명시적으로 비움 */
  delete process.env.ZIME_ASYNC_SYNC;
  const cfg1b = await readConfigInChild({});
  assert(cfg1b.enabled === true, "ZIME_ASYNC_SYNC 미설정 시 asyncSync.enabled === true");

  /* 2. escape hatch — false */
  process.stdout.write("\n[2] ZIME_ASYNC_SYNC=false → OFF\n");
  const cfg2 = await readConfigInChild({ ZIME_ASYNC_SYNC: "false" });
  assert(cfg2.enabled === false, "ZIME_ASYNC_SYNC=false 시 asyncSync.enabled === false");

  /* 3. escape hatch — 0 */
  process.stdout.write("\n[3] ZIME_ASYNC_SYNC=0 → OFF\n");
  const cfg3 = await readConfigInChild({ ZIME_ASYNC_SYNC: "0" });
  assert(cfg3.enabled === false, "ZIME_ASYNC_SYNC=0 시 asyncSync.enabled === false");

  /* 4. 명시적 true */
  process.stdout.write("\n[4] ZIME_ASYNC_SYNC=true → ON\n");
  const cfg4 = await readConfigInChild({ ZIME_ASYNC_SYNC: "true" });
  assert(cfg4.enabled === true, "ZIME_ASYNC_SYNC=true 시 asyncSync.enabled === true");

  /* 5. 신규 필드 노출 */
  process.stdout.write("\n[5] shutdownTimeoutMs / lockStaleMs 필드 존재\n");
  assert(typeof cfg1b.shutdownTimeoutMs === "number", "shutdownTimeoutMs 가 number");
  assert(cfg1b.shutdownTimeoutMs === 30000, "shutdownTimeoutMs 기본값 30000");
  assert(typeof cfg1b.lockStaleMs === "number", "lockStaleMs 가 number");
  assert(cfg1b.lockStaleMs === 30000, "lockStaleMs 기본값 30000");

  /* 6. env 로 shutdownTimeoutMs override */
  process.stdout.write("\n[6] ZIME_DAEMON_SHUTDOWN_TIMEOUT_MS override\n");
  const cfg6 = await readConfigInChild({ ZIME_DAEMON_SHUTDOWN_TIMEOUT_MS: "5000" });
  assert(cfg6.shutdownTimeoutMs === 5000, "shutdownTimeoutMs override 적용");

  /* 7. env 로 lockStaleMs override */
  process.stdout.write("\n[7] ZIME_DAEMON_LOCK_STALE_MS override\n");
  const cfg7 = await readConfigInChild({ ZIME_DAEMON_LOCK_STALE_MS: "12345" });
  assert(cfg7.lockStaleMs === 12345, "lockStaleMs override 적용");

  process.stdout.write(`\n결과: ${passes} passes, ${fails} fails\n`);
  if (fails > 0) process.exit(1);
}

main().catch((err) => {
  console.error("[test-daemon-shutdown] 실행 실패:", err);
  process.exit(1);
});
