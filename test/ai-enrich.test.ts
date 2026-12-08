/**
 * ai_enrich job_type scaffold 테스트 (§A.3 PR-3).
 *
 * 검증 범위:
 *   1. computeAiEnrichIdempotencyKey 의 결정성 — 동일 입력 → 동일 hash
 *   2. memoryId 가 키 생성에 영향 — 다른 memoryId → 다른 hash
 *   3. content 가 키 생성에 영향 — 다른 content → 다른 hash
 *   4. enrichment marker 사이 변경은 hash 에 영향 없음 (cycle 가드)
 *   5. jobQueue 의 (memoryId, kind="ai_enrich") merge dedup 검증
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { computeAiEnrichIdempotencyKey } from "../src/utils/aiEnrichHash.js";
import * as jobQueue from "../src/services/jobQueue.js";

/* ─── 케이스 1~4: idempotencyKey 순수 함수 동작 ─── */

test("ai_enrich: 동일 memoryId + 동일 content → 동일 idempotencyKey", () => {
  const memoryId = "11111111-1111-1111-1111-111111111111";
  const content = "본문 텍스트 A";
  const key1 = computeAiEnrichIdempotencyKey(memoryId, content);
  const key2 = computeAiEnrichIdempotencyKey(memoryId, content);
  assert.equal(key1, key2);
  assert.equal(key1.length, 64); // sha256 hex
});

test("ai_enrich: 동일 memoryId + 다른 content → 다른 idempotencyKey", () => {
  const memoryId = "22222222-2222-2222-2222-222222222222";
  const key1 = computeAiEnrichIdempotencyKey(memoryId, "본문 A");
  const key2 = computeAiEnrichIdempotencyKey(memoryId, "본문 B");
  assert.notEqual(key1, key2);
});

test("ai_enrich: 다른 memoryId + 동일 content → 다른 idempotencyKey", () => {
  const content = "동일 본문";
  const key1 = computeAiEnrichIdempotencyKey(
    "33333333-3333-3333-3333-333333333333",
    content
  );
  const key2 = computeAiEnrichIdempotencyKey(
    "44444444-4444-4444-4444-444444444444",
    content
  );
  assert.notEqual(key1, key2);
});

test("ai_enrich: enrichment marker 사이 변경은 hash 에 영향 없음 (cycle 가드)", () => {
  const memoryId = "55555555-5555-5555-5555-555555555555";
  const baseBody = "원본 본문\n\n";
  const enrichBlockA =
    "<!-- enrichment-start -->\n## Related\n- [[A]]\n<!-- enrichment-end -->";
  const enrichBlockB =
    "<!-- enrichment-start -->\n## Related\n- [[A]]\n- [[B]]\n## Backlinks\n- [[C]]\n<!-- enrichment-end -->";

  // marker 사이만 다르고 marker 밖은 동일 — hash 동일해야 함 (양방향 백링크 cycle 방지)
  const key1 = computeAiEnrichIdempotencyKey(memoryId, baseBody + enrichBlockA);
  const key2 = computeAiEnrichIdempotencyKey(memoryId, baseBody + enrichBlockB);
  assert.equal(key1, key2);

  // marker 가 전혀 없는 원본도 동일 hash 여야 함
  const key3 = computeAiEnrichIdempotencyKey(memoryId, baseBody);
  assert.equal(key1, key3);
});

/* ─── 케이스 5: jobQueue dedup ─── */

let tmpQueueDir: string;

before(async () => {
  /* 임시 큐 디렉토리로 격리 — 운영 ~/.zime-memory/data/queue 침범 방지 */
  tmpQueueDir = await mkdtemp(path.join(tmpdir(), "zime-ai-enrich-test-"));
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

test("ai_enrich: 같은 memoryId 로 두 번 enqueue → 1건으로 merge dedup", async () => {
  const memoryId = "66666666-6666-6666-6666-666666666666";
  const content = "dedup 검증 본문";
  const key = computeAiEnrichIdempotencyKey(memoryId, content);

  const jobId1 = await jobQueue.enqueue({
    kind: "ai_enrich",
    memoryId,
    store: "general",
    payload: {
      memoryId,
      store: "general",
      idempotencyKey: key,
      contentRaw: content,
    },
  });

  const jobId2 = await jobQueue.enqueue({
    kind: "ai_enrich",
    memoryId,
    store: "general",
    payload: {
      memoryId,
      store: "general",
      idempotencyKey: key,
      contentRaw: content,
    },
  });

  /* 같은 memoryId + 같은 kind 은 jobQueue 의 findActiveSameMemoryJob 으로 merge */
  assert.equal(jobId1, jobId2);

  const list = await jobQueue.listJobs();
  const aiEnrichJobs = list.filter((j) => j.kind === "ai_enrich" && j.memoryId === memoryId);
  assert.equal(aiEnrichJobs.length, 1);
});
