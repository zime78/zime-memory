/**
 * P3-5 — 큐 secrets 런타임 거부 테스트.
 *
 * QueueStore 타입("general" | "images" | "files")은 컴파일 타임 가드일 뿐이므로,
 * JS 직접 호출/타입 우회(as any)로 secrets store 가 평문 큐(jobs.sqlite/jobs.log)에
 * 유입되지 않도록 enqueue 의 런타임 assert 를 검증한다.
 *
 * 검증 범위:
 *   1. store="secrets" enqueue → throw + 큐에 잔존 job 없음
 *   2. 정상 store(general) enqueue → 가드 오탐 없이 적재
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import * as jobQueue from "../src/services/jobQueue.js";

let tmpQueueDir: string;

before(async () => {
  /* 임시 큐 디렉토리로 격리 — 운영 ~/.zime-memory/data/queue 침범 방지 */
  tmpQueueDir = await mkdtemp(path.join(tmpdir(), "zime-queue-secrets-test-"));
  process.env.ZIME_JOB_QUEUE_DIR = tmpQueueDir;
  jobQueue._resetForTest();
});

after(async () => {
  jobQueue._resetForTest();
  delete process.env.ZIME_JOB_QUEUE_DIR;
  if (tmpQueueDir) {
    await rm(tmpQueueDir, { recursive: true, force: true });
  }
});

test("enqueue: store='secrets' 는 런타임에서 거부된다 (평문 큐 유입 차단)", async () => {
  const memoryId = "77777777-7777-7777-7777-777777777777";
  await assert.rejects(
    () =>
      jobQueue.enqueue({
        kind: "reembed",
        memoryId,
        /* QueueStore 타입을 의도적으로 우회해 런타임 가드를 검증한다 */
        store: "secrets" as unknown as jobQueue.QueueStore,
        payload: {
          memoryId,
          store: "general",
          text: "secret-value-must-not-reach-plaintext-queue",
        },
      }),
    /secrets.*not allowed/
  );

  /* 거부된 job 이 큐(디스크/메모리)에 남지 않아야 한다 */
  const list = await jobQueue.listJobs();
  assert.equal(
    list.filter((j) => j.memoryId === memoryId).length,
    0
  );
});

test("enqueue: 정상 store(general)는 가드 오탐 없이 적재된다", async () => {
  const memoryId = "88888888-8888-8888-8888-888888888888";
  const jobId = await jobQueue.enqueue({
    kind: "reembed",
    memoryId,
    store: "general",
    payload: {
      memoryId,
      store: "general",
      text: "normal content",
    },
  });
  assert.ok(jobId);

  const list = await jobQueue.listJobs();
  assert.equal(list.filter((j) => j.memoryId === memoryId).length, 1);
});
