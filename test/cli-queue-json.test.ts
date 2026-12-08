/**
 * `zime-memory queue` 출력 E2E 테스트
 *
 * 검증 범위:
 *  - root-level `--json`(`zime-memory --json queue status|list|dlq`)을 서브커맨드 `--json` 과 같게 적용한다.
 *  - 서브커맨드 위치 `--json`(`queue status --json`)은 기존처럼 동작한다.
 *  - 파이프 stdout 으로 64KiB 를 넘는 `queue list` JSON 이 잘리지 않고 끝까지 출력된다.
 *  - stdout 쓰기 오류(ENOSPC)는 main.ts catch 를 거쳐 stderr 한국어 안내 + exit 1 로 끝난다.
 *
 * 전략: ZIME_JOB_QUEUE_DIR 를 임시 디렉토리로 격리하고(운영 ~/.zime-memory/data/queue 미접촉)
 * 실제 CLI(main.ts)를 tsx 로 spawn 한다. 대용량 목록은 테스트 프로세스에서 jobQueue API 로 미리 적재한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import * as jobQueue from "../src/services/jobQueue.js";

/** 대용량 목록 검증용 적재 건수 — payload text 포함 pretty JSON 이 200KB 를 넘도록 잡는다 */
const BULK_JOB_COUNT = 400;

let queueDir: string;

before(async () => {
  queueDir = await mkdtemp(path.join(tmpdir(), "zime-cli-queue-json-"));
});

after(async () => {
  jobQueue._resetForTest();
  delete process.env.ZIME_JOB_QUEUE_DIR;
  await rm(queueDir, { recursive: true, force: true });
});

/**
 * 실제 CLI 엔트리(main.ts)를 격리된 큐 디렉토리로 spawn 하고 결과를 수집한다.
 * stdout 은 파이프로 받아 Buffer 로 모은 뒤 마지막에 디코딩한다.
 *
 * @param args - CLI 인자 (root 플래그 + 서브커맨드)
 * @param extraEnv - 케이스별 env 덮어쓰기 (예: stdout 쓰기 실패 재현용 NODE_OPTIONS preload)
 */
function runCli(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string; stdoutBytes: number }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ZIME_JOB_QUEUE_DIR: queueDir, ZIME_REMOTE: "false", ...extraEnv },
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => {
      const stdoutBuf = Buffer.concat(out);
      resolve({
        code,
        stdout: stdoutBuf.toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutBytes: stdoutBuf.length,
      });
    });
  });
}

test("root --json queue status → JSON 객체 출력", async () => {
  const r = await runCli(["--json", "queue", "status"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.equal(typeof out.worker, "string");
  assert.equal(out.active, 0);
  assert.equal(out.dlq, 0);
  assert.equal(out.queueDir, queueDir);
});

test("서브커맨드 위치 queue status --json 도 기존처럼 JSON 출력", async () => {
  const r = await runCli(["queue", "status", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal((JSON.parse(r.stdout) as Record<string, unknown>).total, 0);
});

test("root --json 없이 queue status 는 텍스트 출력 (JSON 아님)", async () => {
  const r = await runCli(["queue", "status"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^worker=/);
});

test("root --json queue list / queue dlq → 빈 JSON 배열", async () => {
  const list = await runCli(["--json", "queue", "list"]);
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);

  const dlq = await runCli(["--json", "queue", "dlq"]);
  assert.equal(dlq.code, 0, dlq.stderr);
  assert.deepEqual(JSON.parse(dlq.stdout), []);
});

test("root --json queue list: 200KB 이상 목록도 파이프 stdout 에서 잘리지 않는다", async () => {
  // 테스트 프로세스에서 같은 임시 큐 디렉토리에 대량 적재한 뒤 DB 핸들을 닫는다
  process.env.ZIME_JOB_QUEUE_DIR = queueDir;
  jobQueue._resetForTest();
  const text = "q".repeat(600);
  for (let i = 0; i < BULK_JOB_COUNT; i++) {
    const memoryId = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    await jobQueue.enqueue({ kind: "reembed", memoryId, store: "general", payload: { memoryId, store: "general", text } });
  }
  jobQueue._resetForTest();

  const r = await runCli(["--json", "queue", "list"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdoutBytes > 200 * 1024, `출력이 200KB 를 넘어야 한다 (실제 ${r.stdoutBytes}B)`);
  const jobs = JSON.parse(r.stdout) as Array<{ memoryId: string }>;
  assert.equal(jobs.length, BULK_JOB_COUNT);
  assert.equal(r.stdoutBytes, Buffer.byteLength(`${JSON.stringify(jobs, null, 2)}\n`));
});

test("queue status: stdout 쓰기 실패(ENOSPC) → exit 0 이 아닌 exit 1 + stderr 한국어 안내", async () => {
  // 자식 CLI 의 stdout._write 를 ENOSPC 로 실패시키는 preload (data: URL) — 실제 Writable 오류 경로를 탄다
  const preload = `data:text/javascript,${encodeURIComponent(
    "process.stdout._write = (_chunk, _encoding, callback) => callback(" +
      "Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }));",
  )}`;
  const r = await runCli(["--json", "queue", "status"], { NODE_OPTIONS: `--import=${preload}` });
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /\[zime-memory\] stdout 쓰기 실패\(ENOSPC\)/);
});
