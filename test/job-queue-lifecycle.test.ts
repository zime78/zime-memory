/**
 * P2-11 ① — jobQueue 트랜잭션/동시성/DLQ 수명주기 테스트.
 *
 * jobs.sqlite 가 진실의 원천인 작업 큐의 데이터 정합성 직결 경로를 검증한다.
 * 외부 서비스(Qdrant/MinIO/임베딩 서버) 의존 없음 — ZIME_JOB_QUEUE_DIR 임시 디렉토리로 격리.
 *
 * 검증 범위:
 *   1. enqueue 기본 적재(queued, attempts=0) + 같은 memoryId+kind merge dedup(payload 덮어쓰기)
 *   2. FIFO — created_at 오름차순으로 dequeue
 *   3. 동시 dequeue — job 1건에 대해 단일 승자 (중복 dequeue 방지)
 *   4. 동시 dequeue — 서로 다른 memoryId 2건은 각각 분배
 *   5. 같은 memoryId 직렬화 — processing 중에는 같은 memoryId 의 후속 job 차단
 *   6. markRetry → retrying 전환(attempts+1) + 재dequeue 가능
 *   7. markDone — 큐 제거 + completed 마커(isComplete) + notify 파일 + waitForCompletion
 *   8. DLQ 전이 — markDlq → 활성 조회/dequeue 제외 + stats 반영 + retryDlqJob 복구
 *   9. retryAllDlq — DLQ 일괄 복구
 *  10. 클라이언트는 처리 중인 작업을 보존하고 워커 시작 때만 복구한다.
 *
 * (secrets store 의 enqueue 런타임 거부는 queue-secrets-guard.test.ts 에서 별도 검증)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";

import * as jobQueue from "../src/services/jobQueue.js";

let tmpQueueDir: string;

before(async () => {
  /* 임시 큐 디렉토리로 격리 — 운영 ~/.zime-memory/data/queue 침범 방지 */
  tmpQueueDir = await mkdtemp(path.join(tmpdir(), "zime-queue-lifecycle-test-"));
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

/** reembed JobInput 을 생성한다 (테스트 기본 헬퍼) */
function makeReembed(memoryId: string, text = "기본 본문"): jobQueue.JobInput {
  return {
    kind: "reembed",
    memoryId,
    store: "general",
    payload: { memoryId, store: "general", text },
  };
}

/** ai_enrich JobInput 을 생성한다 (kind 별 dedup 분리 검증 헬퍼) */
function makeAiEnrich(memoryId: string): jobQueue.JobInput {
  return {
    kind: "ai_enrich",
    memoryId,
    store: "general",
    payload: {
      memoryId,
      store: "general",
      idempotencyKey: `idem-${memoryId}`,
    },
  };
}

/**
 * 테스트 잔여 job 정리 헬퍼.
 * markDone 은 상태(queued/processing/retrying/paused/dlq)와 무관하게 jobs 행을 제거하므로
 * 각 테스트 종료 시 호출해 다음 테스트의 dequeue/stats 가 오염되지 않도록 한다.
 */
async function purge(...jobIds: string[]): Promise<void> {
  for (const id of jobIds) {
    await jobQueue.markDone(id);
  }
}

/** epoch ms 단위 created_at 차이를 보장하기 위한 짧은 대기 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ─── 1. enqueue 기본 적재 + merge dedup ─── */

test("enqueue: 기본 적재 — queued 상태 + attempts 0, 같은 memoryId+kind 는 payload merge dedup", async () => {
  const memoryId = "a0000001-0000-4000-8000-000000000001";
  const id1 = await jobQueue.enqueue(makeReembed(memoryId, "첫번째 본문"));

  const job1 = await jobQueue.queryByMemoryId(memoryId);
  assert.ok(job1);
  assert.equal(job1.id, id1);
  assert.equal(job1.status, "queued");
  assert.equal(job1.attempts, 0);

  /* 같은 memoryId+kind 재적재 → 신규 행 없이 기존 job 에 payload 덮어쓰기(merge) */
  const id2 = await jobQueue.enqueue(makeReembed(memoryId, "두번째 본문"));
  assert.equal(id2, id1);

  const merged = await jobQueue.queryByMemoryId(memoryId);
  assert.ok(merged);
  assert.equal((merged.payload as { text?: string }).text, "두번째 본문");

  const rows = (await jobQueue.listJobs()).filter((j) => j.memoryId === memoryId);
  assert.equal(rows.length, 1);

  await purge(id1);
});

/* ─── 2. FIFO ─── */

test("dequeue: FIFO — created_at 이 오래된 job 부터 반환된다", async () => {
  const olderMemory = "a0000002-0000-4000-8000-000000000001";
  const newerMemory = "a0000002-0000-4000-8000-000000000002";
  const idOlder = await jobQueue.enqueue(makeReembed(olderMemory));
  await sleep(5); /* created_at(epoch ms) 차이 보장 */
  const idNewer = await jobQueue.enqueue(makeReembed(newerMemory));

  const first = await jobQueue.dequeue();
  const second = await jobQueue.dequeue();
  assert.equal(first?.id, idOlder);
  assert.equal(first?.status, "processing");
  assert.equal(second?.id, idNewer);

  await purge(idOlder, idNewer);
});

/* ─── 3. 동시 dequeue 단일 승자 ─── */

test("dequeue 동시 호출: job 1건은 단일 승자만 가져간다 (중복 dequeue 방지)", async () => {
  const memoryId = "a0000003-0000-4000-8000-000000000001";
  const id = await jobQueue.enqueue(makeReembed(memoryId));

  const [a, b] = await Promise.all([jobQueue.dequeue(), jobQueue.dequeue()]);
  const winners = [a, b].filter((j) => j !== null);
  assert.equal(winners.length, 1);
  assert.equal(winners[0]?.id, id);
  assert.equal(winners[0]?.status, "processing");

  await purge(id);
});

/* ─── 4. 동시 dequeue 분배 ─── */

test("dequeue 동시 호출: 서로 다른 memoryId 2건은 각각 분배된다", async () => {
  const m1 = "a0000004-0000-4000-8000-000000000001";
  const m2 = "a0000004-0000-4000-8000-000000000002";
  const id1 = await jobQueue.enqueue(makeReembed(m1));
  await sleep(2);
  const id2 = await jobQueue.enqueue(makeReembed(m2));

  const [a, b] = await Promise.all([jobQueue.dequeue(), jobQueue.dequeue()]);
  assert.ok(a);
  assert.ok(b);
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.id, b.id].sort(), [id1, id2].sort());

  await purge(id1, id2);
});

/* ─── 5. 같은 memoryId 직렬화 ─── */

test("같은 memoryId 직렬화: processing 중에는 후속 job dequeue 차단, 완료 후 해제", async () => {
  const memoryId = "a0000005-0000-4000-8000-000000000001";
  const firstId = await jobQueue.enqueue(makeReembed(memoryId));
  const first = await jobQueue.dequeue();
  assert.equal(first?.id, firstId);

  /* processing 중인 memoryId 의 다른 kind job — merge 없이 별도 적재되어야 한다 */
  const enrichId = await jobQueue.enqueue(makeAiEnrich(memoryId));
  assert.notEqual(enrichId, firstId);

  /* 같은 memoryId 가 processing 인 동안에는 후속 job 이 dequeue 되지 않는다 */
  assert.equal(await jobQueue.dequeue(), null);

  /* 완료 후 차단 해제 — 후속 job 이 dequeue 가능 */
  await jobQueue.markDone(firstId);
  const next = await jobQueue.dequeue();
  assert.equal(next?.id, enrichId);

  await purge(enrichId);
});

/* ─── 6. markRetry ─── */

test("markRetry: retrying 전환 + attempts 증가 + 재dequeue 가능", async () => {
  const memoryId = "a0000006-0000-4000-8000-000000000001";
  const id = await jobQueue.enqueue(makeReembed(memoryId));
  const job = await jobQueue.dequeue();
  assert.equal(job?.id, id);

  await jobQueue.markRetry(id, "일시 오류");
  const retried = await jobQueue.queryByMemoryId(memoryId);
  assert.equal(retried?.status, "retrying");
  assert.equal(retried?.attempts, 1);
  assert.equal(retried?.lastError, "일시 오류");

  /* retrying job 은 다시 dequeue 가능 */
  const again = await jobQueue.dequeue();
  assert.equal(again?.id, id);
  assert.equal(again?.status, "processing");

  await purge(id);
});

/* ─── 7. markDone ─── */

test("markDone: 큐 제거 + completed 마커 + notify 파일 + waitForCompletion 즉시 완료", async () => {
  const memoryId = "a0000007-0000-4000-8000-000000000001";
  const id = await jobQueue.enqueue(makeReembed(memoryId));
  const job = await jobQueue.dequeue();
  assert.equal(job?.id, id);

  await jobQueue.markDone(id);

  /* 활성 큐에서 제거 + completed_jobs 마커 영속 */
  assert.equal(await jobQueue.queryByMemoryId(memoryId), null);
  assert.equal(await jobQueue.isComplete(id), true);

  /* cross-process `--wait-sync` 용 notify 파일이 생성된다 */
  assert.equal(existsSync(path.join(tmpQueueDir, "notify", `${id}.done`)), true);

  /* 이미 완료된 job 의 waitForCompletion 은 즉시 true */
  assert.equal(await jobQueue.waitForCompletion(id, 2000), true);
});

/* ─── 8. DLQ 전이 + 복구 ─── */

test("DLQ 전이: markDlq → 활성 조회/dequeue 제외 + stats 반영 + retryDlqJob 복구", async () => {
  const memoryId = "a0000008-0000-4000-8000-000000000001";
  const id = await jobQueue.enqueue(makeReembed(memoryId));
  const job = await jobQueue.dequeue();
  assert.equal(job?.id, id);

  /* 재시도 소진 → DLQ 격리 */
  await jobQueue.markDlq(id, "재시도 소진");
  assert.equal(await jobQueue.waitForJobOutcome(id, 1000), "failed");

  const dlqList = await jobQueue.listJobs("dlq");
  assert.equal(dlqList.length, 1);
  assert.equal(dlqList[0].id, id);
  assert.equal(dlqList[0].lastError, "재시도 소진");

  /* dlq job 은 활성 조회(queryByMemoryId)와 dequeue 대상에서 제외된다 */
  assert.equal(await jobQueue.queryByMemoryId(memoryId), null);
  assert.equal(await jobQueue.dequeue(), null);

  const stats = await jobQueue.getQueueStats();
  assert.equal(stats.dlq, 1);
  assert.equal(stats.total, 1);

  /* retryDlqJob — dlq → retrying, attempts 리셋 + lastError 클리어 */
  assert.equal(await jobQueue.retryDlqJob(id), true);
  const recovered = await jobQueue.queryByMemoryId(memoryId);
  assert.equal(recovered?.status, "retrying");
  assert.equal(recovered?.attempts, 0);
  assert.equal(recovered?.lastError, undefined);

  /* 이미 dlq 가 아닌 job 은 false */
  assert.equal(await jobQueue.retryDlqJob(id), false);

  await purge(id);
});

/* ─── 9. retryAllDlq ─── */

test("retryAllDlq: DLQ 전체를 retrying 으로 일괄 복구한다", async () => {
  const m1 = "a0000009-0000-4000-8000-000000000001";
  const m2 = "a0000009-0000-4000-8000-000000000002";
  const id1 = await jobQueue.enqueue(makeReembed(m1));
  await sleep(2);
  const id2 = await jobQueue.enqueue(makeReembed(m2));
  const d1 = await jobQueue.dequeue();
  const d2 = await jobQueue.dequeue();
  assert.ok(d1);
  assert.ok(d2);

  await jobQueue.markDlq(d1.id, "fail-1");
  await jobQueue.markDlq(d2.id, "fail-2");
  assert.equal((await jobQueue.listJobs("dlq")).length, 2);

  const restored = await jobQueue.retryAllDlq();
  assert.equal(restored, 2);
  assert.equal((await jobQueue.listJobs("dlq")).length, 0);
  assert.equal((await jobQueue.listJobs("retrying")).length, 2);

  await purge(id1, id2);
});


/* ─── 10. init catch-up ─── */

test("큐 조회는 처리 중인 작업을 보존하고 워커 재시작은 중단된 작업을 복구한다", async () => {
  const memoryId = "a0000011-0000-4000-8000-000000000001";
  const id = await jobQueue.enqueue(makeReembed(memoryId));
  const job = await jobQueue.dequeue();
  assert.equal(job?.id, id);
  assert.equal(job?.status, "processing");

  /* 다른 프로세스가 기존 DB를 여는 동작을 재현한다. */
  jobQueue._resetForTest();
  assert.equal((await jobQueue.getQueueStats()).processing, 1);
  assert.equal((await jobQueue.queryByMemoryId(memoryId))?.attempts, 0);
  const nextId = await jobQueue.enqueue(makeReembed(memoryId, "새로운 본문"));
  assert.notEqual(nextId, id);
  assert.equal(await jobQueue.enqueue(makeReembed(memoryId, "처리 중 수정")), nextId);
  assert.equal(await jobQueue.dequeue(), null);

  await jobQueue.recoverProcessingJobs();
  const [revived] = await jobQueue.listJobs("retrying");
  assert.equal(revived?.id, id);
  assert.equal(revived?.status, "retrying");
  assert.equal(revived?.attempts, 1);

  /* 회복된 job 은 다시 dequeue 가능 */
  const requeued = await jobQueue.dequeue();
  assert.equal(requeued?.id, id);
  await purge(id);

  assert.equal(await jobQueue.enqueue(makeReembed(memoryId, "마지막 수정")), nextId);
  const next = await jobQueue.dequeue();
  assert.equal(next?.id, nextId);
  assert.equal((next?.payload as jobQueue.ReembedPayload).text, "마지막 수정");
  await purge(nextId);
});
