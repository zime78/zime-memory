#!/usr/bin/env node
/**
 * Phase 2 — jobQueue 단위 테스트.
 *
 * 검증 항목:
 *   1. enqueue → dequeue → markDone 기본 흐름
 *   2. per-ID FIFO + 병합 dedup (같은 memoryId 의 queued job 은 payload 만 갱신)
 *   3. processing 중인 memoryId 의 dedup 차단 (별도 적재)
 *   4. waitForCompletion (case A in-process)
 *   5. 재시작 catch-up (processing → retrying)
 *   6. isComplete dedup 마커
 *   7. concurrent enqueue 100회 유실 없음
 *   8. legacy jobs-index.json 1회 import 후 .bak 보관
 *
 * 실행: ZIME_JOB_QUEUE_DIR=/tmp/zm-test-queue node scripts/test-job-queue.mjs
 */

import { rm, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const TMP_DIR = process.env.ZIME_JOB_QUEUE_DIR ?? "/tmp/zm-test-queue";

async function reset() {
  if (existsSync(TMP_DIR)) await rm(TMP_DIR, { recursive: true, force: true });
  await mkdir(TMP_DIR, { recursive: true });
}

async function main() {
  /* 환경변수 사전 설정 후 모듈 import */
  process.env.ZIME_JOB_QUEUE_DIR = TMP_DIR;
  await reset();

  const mod = await import(path.resolve("dist/services/jobQueue.js"));
  const q = mod;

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

  /* ── Test 1: enqueue → dequeue → markDone */
  process.stdout.write("Test 1: 기본 흐름\n");
  await q.init();
  const j1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-1",
    store: "general",
    payload: { memoryId: "mem-1", store: "general", text: "t1" },
  });
  assert(typeof j1 === "string", "jobId is string");
  const dq = await q.dequeue();
  assert(dq && dq.id === j1, "dequeue returns the enqueued job");
  assert(dq.status === "processing", "dequeued job is processing");
  await q.markDone(j1);
  const isC = await q.isComplete(j1);
  assert(isC === true, "markDone → isComplete=true");
  const reC = await q.queryByMemoryId("mem-1");
  assert(reC === null, "queryByMemoryId after markDone returns null");

  /* ── Test 2: 병합 dedup (같은 memoryId의 queued job 갱신) */
  process.stdout.write("\nTest 2: 병합 dedup\n");
  q._resetForTest();
  await q.init();
  const a1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-2",
    store: "general",
    payload: { memoryId: "mem-2", store: "general", text: "v1" },
  });
  const a2 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-2",
    store: "general",
    payload: { memoryId: "mem-2", store: "general", text: "v2" },
  });
  assert(a1 === a2, "same memoryId → merged jobId returned");
  const stats = await q.getQueueStats();
  assert(stats.queued === 1, "still 1 queued after merge");
  const dq2 = await q.dequeue();
  assert(dq2.payload.text === "v2", "merged payload reflects last enqueue");
  await q.markDone(dq2.id);

  /* ── Test 3: processing 중인 memoryId 의 별도 적재 */
  process.stdout.write("\nTest 3: processing 중 별도 적재\n");
  q._resetForTest();
  await q.init();
  const b1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-3",
    store: "general",
    payload: { memoryId: "mem-3", store: "general", text: "p1" },
  });
  const proc = await q.dequeue();
  assert(proc.id === b1, "first dequeue returns first job");
  /* 같은 memoryId 가 processing 인 동안 enqueue → 별도 job */
  const b2 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-3",
    store: "general",
    payload: { memoryId: "mem-3", store: "general", text: "p2" },
  });
  assert(b2 !== b1, "new job is separate from in-flight job");
  /* 같은 memoryId 가 processing 이므로 dequeue 는 null */
  const dq3 = await q.dequeue();
  assert(dq3 === null, "dequeue blocks while same memoryId is processing");
  await q.markDone(b1);
  /* 이제 b2 dequeue 가능 */
  const dq3b = await q.dequeue();
  assert(dq3b && dq3b.id === b2, "after markDone, second job is dequeued");
  await q.markDone(b2);

  /* ── Test 4: waitForCompletion case A in-process */
  process.stdout.write("\nTest 4: waitForCompletion (in-process)\n");
  q._resetForTest();
  await q.init();
  const c1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-4",
    store: "general",
    payload: { memoryId: "mem-4", store: "general", text: "w1" },
  });
  /* 백그라운드에서 markDone 트리거 */
  setTimeout(() => {
    void (async () => {
      const j = await q.dequeue();
      await q.markDone(j.id);
    })();
  }, 100);
  const ok = await q.waitForCompletion(c1, 5000);
  assert(ok === true, "waitForCompletion resolves true on markDone");

  /* ── Test 5: 재시작 catch-up (processing → retrying) */
  process.stdout.write("\nTest 5: 재시작 catch-up\n");
  q._resetForTest();
  await q.init();
  const d1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-5",
    store: "general",
    payload: { memoryId: "mem-5", store: "general", text: "r1" },
  });
  await q.dequeue(); /* processing 으로 전환 */
  /* 일반 클라이언트 초기화는 처리 중인 작업을 건드리지 않는다. */
  q._resetForTest();
  await q.init();
  assert((await q.queryByMemoryId("mem-5"))?.status === "processing", "init preserves active work");
  await q.recoverProcessingJobs();
  const job = await q.queryByMemoryId("mem-5");
  assert(job && job.status === "retrying", "processing → retrying after restart");
  assert(job && job.attempts === 1, "attempts incremented");
  const dq5 = await q.dequeue();
  assert(dq5 && dq5.id === d1, "retrying job is re-dequeued");
  await q.markDone(d1);

  /* ── Test 6: timeout */
  process.stdout.write("\nTest 6: waitForCompletion timeout\n");
  q._resetForTest();
  await q.init();
  const e1 = await q.enqueue({
    kind: "reembed",
    memoryId: "mem-6",
    store: "general",
    payload: { memoryId: "mem-6", store: "general", text: "t" },
  });
  const t0 = Date.now();
  const ok2 = await q.waitForCompletion(e1, 1500);
  const elapsed = Date.now() - t0;
  assert(ok2 === false, "waitForCompletion returns false on timeout");
  assert(elapsed >= 1400 && elapsed <= 3500, `timeout in expected range (~1500ms, got ${elapsed})`);

  /* ── Test 7: concurrent enqueue 100회 */
  process.stdout.write("\nTest 7: concurrent enqueue 100\n");
  q._resetForTest();
  await reset();
  await q.init();
  const ids = await Promise.all(
    Array.from({ length: 100 }, (_, i) =>
      q.enqueue({
        kind: "reembed",
        memoryId: `mem-9-${i}`,
        store: "general",
        payload: { memoryId: `mem-9-${i}`, store: "general", text: `t-${i}` },
      })
    )
  );
  assert(new Set(ids).size === 100, "100 unique jobs enqueued");
  const stats9 = await q.getQueueStats();
  assert(stats9.queued === 100, "100 queued jobs present after concurrent enqueue");
  let done9 = 0;
  while (true) {
    const job9 = await q.dequeue();
    if (!job9) break;
    await q.markDone(job9.id);
    done9++;
  }
  assert(done9 === 100, "100 queued jobs drained exactly once");
  const stats9b = await q.getQueueStats();
  assert(stats9b.total === 0, "completed jobs do not reappear as active");

  /* ── Test 8: legacy jobs-index.json import */
  process.stdout.write("\nTest 8: legacy jobs-index.json import\n");
  q._resetForTest();
  await reset();
  const legacyIndex = path.join(TMP_DIR, "jobs-index.json");
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(
      legacyIndex,
      JSON.stringify({
        version: 1,
        jobs: [
          {
            id: "legacy-job-1",
            kind: "reembed",
            memoryId: "legacy-mem-1",
            store: "general",
            payload: { memoryId: "legacy-mem-1", store: "general", text: "legacy" },
            status: "queued",
            attempts: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      }),
      "utf8",
    )
  );
  await q.init();
  const legacyJob = await q.dequeue();
  assert(legacyJob && legacyJob.id === "legacy-job-1", "legacy index imported into sqlite");
  assert(!existsSync(legacyIndex), "legacy jobs-index.json moved away");
  assert(existsSync(`${legacyIndex}.bak`), "legacy jobs-index.json .bak preserved");

  process.stdout.write(`\n=== RESULT: ${passes} pass / ${fails} fail ===\n`);
  process.exit(fails === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`FATAL: ${err.stack ?? err}\n`);
  process.exit(2);
});
