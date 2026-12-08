/**
 * RF8/F5 — 큐 경로 update 가 동시에 들어온 soft-delete 를 되돌리면(deletedAt 삭제) 안 된다.
 *
 * 결함: C2 수정이 큐 경로(daemon 활성 + 본문 변경)의 payload 쓰기를 전체 교체(`PUT /points/payload`)로 바꿔,
 * update 가 payload 를 읽은 뒤(getMemoryById)부터 쓰기 전까지 끼어든 soft-delete(`deletedAt` set_payload)를
 * 지웠다 → 삭제한 메모리가 다시 보였다. 이전 큐 경로(set_payload 병합)는 deletedAt 을 보존했다.
 *
 * 검증 (Qdrant 의미를 흉내 낸 가짜 서버 — set/overwrite/delete payload·batch 를 실제 의미대로 반영):
 *   - update 의 첫 쓰기 요청을 붙잡고, 그 사이 실제 코드 경로(qdrantService.deleteMemory)로 soft-delete 를 먼저 적용
 *   - 본문만 변경 / ttl permanent / published 전환 모두 deletedAt 이 남고, C2 의 ttl·expiresAt 제거는 유지
 *   - 동시 writer 가 추가한 새 키도 보존
 *   - 요청 형태: 지울 키가 없으면 set_payload 1회, 있으면 batch 1회 [delete_payload, set_payload] (deletedAt 미포함)
 *   - 제거 키 = 읽은 payload 기준 ∪ 요청 의도 기준 — 읽은 뒤 동시 writer 가 넣은 expiresAt 도 permanent·0h·published 전환이 지운다
 *   - 읽은 뒤 동시 hard-delete 된 포인트는 update 쓰기가 실패할 뿐 다시 생기지 않는다(없는 포인트의 payload 연산은 404)
 *   - mergeMemoryPayload 는 deletedAt 을 쓰지도 지우지도 않는다(payload 에 실려 와도 set 에서 뺀다)
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetch as undiciFetch } from "undici";

const MEMORY_ID = "33333333-3333-4333-8333-333333333333";
const COLLECTION = "memory_update_queue_race";
const ORIGINAL_VECTOR = [1, 0, 0, 0];
const FALLBACK_VECTOR = [0, 1, 0, 0];
const EXPIRES_AT = "2026-10-01T00:00:00.000Z";

type StoredPoint = { id: string; vector: number[]; payload: Record<string, unknown> };
/** 가짜 Qdrant 가 받은 쓰기 요청 기록 — source 는 붙잡힌 update 쓰기인지, 그 사이 끼어든 동시 쓰기인지 */
type WriteRecord = { source: "update" | "concurrent"; method: string; path: string; body: Record<string, unknown> };

let server: Server;
let storedPoint: StoredPoint;
/** hard-delete 로 포인트가 없어졌는지 — 없는 포인트의 retrieve 는 빈 결과, payload 연산은 404(실제 Qdrant 의미) */
let pointDeleted: boolean;
let writes: WriteRecord[];
let unexpectedRequests: string[];
/** 다음 쓰기 요청을 적용하기 직전에 한 번 실행할 동시 쓰기 (없으면 즉시 적용) */
let beforeNextWrite: (() => Promise<void>) | undefined;
let embeddingUnavailable = false;
let inConcurrentWrite = false;
let memoryUpdate: typeof import("../src/tools/memoryUpdate.js").memoryUpdate;
let memorySave: typeof import("../src/tools/memorySave.js");
let jobQueue: typeof import("../src/services/jobQueue.js");
let qdrant: typeof import("../src/services/qdrantService.js");
const nativeFetch = globalThis.fetch;
/** HOME·큐 디렉터리를 격리하는 임시 루트 (heartbeat.json 과 jobs.sqlite 가 공유 queue 에만 생긴다) */
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-update-race-"));
const heartbeatPath = path.join(tmpRoot, "queue", "heartbeat.json");

/** 만료 예정 draft 초기 포인트 (아직 soft-delete 되지 않음) */
function initialPoint(): StoredPoint {
  return {
    id: MEMORY_ID,
    vector: [...ORIGINAL_VECTOR],
    payload: {
      content: "원래 본문",
      title: "경쟁 테스트 메모",
      tags: ["race"],
      category: "note",
      priority: "medium",
      status: "draft",
      ttl: "3d",
      expiresAt: EXPIRES_AT,
      createdAt: "2026-09-28T00:00:00.000Z",
      updatedAt: "2026-09-28T00:00:00.000Z",
      store: "general",
      embed_status: "synced",
      legacyKey: "keep-me",
    },
  };
}

/**
 * 요청 본문 JSON 을 읽는다 (본문이 없으면 빈 객체).
 *
 * @param req - 가짜 Qdrant 가 받은 요청
 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

/** Qdrant 의 JSON 직렬화처럼 undefined 값 키를 떨군 사본을 만든다 */
function dropUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

/**
 * 단일 포인트 대상 payload 연산 하나를 Qdrant 의미대로 적용한다.
 *
 * @param kind - 연산 종류 (set_payload=병합, overwrite_payload=전체 교체, delete_payload=키 제거)
 * @param op - 연산 본문 (points 는 이 테스트의 단일 포인트만 대상)
 */
function applyPayloadOp(kind: string, op: Record<string, unknown>): void {
  if (op.filter && !matchesFilter(op.filter)) return;
  const points = op.points as string[] | undefined;
  if (!op.filter) assert.deepEqual(points, [storedPoint.id], `${kind} 는 대상 포인트 1개만 지정해야 한다`);
  if (kind === "set_payload") {
    storedPoint.payload = { ...storedPoint.payload, ...dropUndefined(op.payload as Record<string, unknown>) };
  } else if (kind === "overwrite_payload") {
    storedPoint.payload = dropUndefined(op.payload as Record<string, unknown>);
  } else if (kind === "delete_payload") {
    for (const key of op.keys as string[]) delete storedPoint.payload[key];
  } else {
    throw new Error(`지원하지 않는 batch 연산: ${kind}`);
  }
}

function matchesFilter(filter: unknown): boolean {
  const { must } = filter as {
    must: Array<{ has_id?: string[]; key?: string; match?: { value: string }; is_empty?: { key: string } }>;
  };
  return must.every((condition) => {
    if (condition.has_id) return condition.has_id.includes(storedPoint.id);
    if (condition.is_empty) return storedPoint.payload[condition.is_empty.key] == null;
    if (condition.key && condition.match) return storedPoint.payload[condition.key] === condition.match.value;
    throw new Error("예상하지 않은 필터");
  });
}

/** 쓰기 요청인지 판정한다 (retrieve 는 POST /points 이지만 읽기다) */
function isWrite(method: string | undefined, pathname: string): boolean {
  const pointsPath = `/collections/${COLLECTION}/points`;
  return (
    (method === "PUT" && pathname === pointsPath) ||
    (method === "PUT" && pathname === `${pointsPath}/vectors`) ||
    ((method === "POST" || method === "PUT") && pathname === `${pointsPath}/payload`) ||
    (method === "POST" && pathname === `${pointsPath}/payload/delete`) ||
    (method === "POST" && pathname === `${pointsPath}/batch`) ||
    (method === "POST" && pathname === `${pointsPath}/delete`)
  );
}

/** daemon heartbeat 를 지금 시각으로 갱신한다 — isDaemonAlive() 를 true 로 만들어 큐 경로를 탄다 */
function touchHeartbeat(): void {
  mkdirSync(path.dirname(heartbeatPath), { recursive: true });
  writeFileSync(heartbeatPath, JSON.stringify({ pid: process.pid, ts: Date.now() }));
}

/** update 가 기록한 쓰기 요청만 추린다 */
function updateWrites(): WriteRecord[] {
  return writes.filter((w) => w.source === "update");
}

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readJson(req);
    const ok = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result, status: "ok", time: 0 }));
    };
    const pointsPath = `/collections/${COLLECTION}/points`;

    // retrieve — 실제 Qdrant 처럼 soft-delete 여부와 무관하게 포인트를 돌려준다(숨김은 getMemoryById 가 한다)
    if (req.method === "POST" && url.pathname === pointsPath) {
      ok(pointDeleted ? [] : [{
        id: storedPoint.id,
        payload: structuredClone(storedPoint.payload),
        ...(body.with_vector === true ? { vector: [...storedPoint.vector] } : {}),
      }]);
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/embeddings") {
      if (embeddingUnavailable) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "embedding unavailable" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: FALLBACK_VECTOR }] }));
      return;
    }
    if (!isWrite(req.method, url.pathname)) {
      unexpectedRequests.push(`${req.method} ${url.pathname}`);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "error", result: null }));
      return;
    }

    // 쓰기 훅: update 의 쓰기를 적용하기 전에 동시 쓰기를 먼저 끝낸다 (결정적 경쟁 재현)
    if (beforeNextWrite && !inConcurrentWrite) {
      const concurrentWrite = beforeNextWrite;
      beforeNextWrite = undefined;
      inConcurrentWrite = true;
      try {
        await concurrentWrite();
      } finally {
        inConcurrentWrite = false;
      }
    }
    writes.push({
      source: inConcurrentWrite ? "concurrent" : "update",
      method: req.method ?? "",
      path: url.pathname.slice(pointsPath.length) || "/",
      body,
    });

    if (url.pathname === `${pointsPath}/delete`) {
      // hard delete — 포인트 자체를 없앤다(qdrantService.hardDeleteMemory)
      pointDeleted = true;
      ok({ operation_id: 4, status: "completed" });
    } else if (req.method === "PUT" && url.pathname === pointsPath) {
      // upsert — 포인트 전체(벡터+payload) 교체. 없는 포인트도 다시 만든다(Qdrant 의미)
      storedPoint = structuredClone((body.points as StoredPoint[])[0]);
      pointDeleted = false;
      ok({ operation_id: 1, status: "completed" });
    } else if (pointDeleted) {
      // 실제 Qdrant 처럼 없는 포인트의 payload 연산(batch 포함)은 404 로 실패하고 아무것도 만들지 않는다
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: { error: `Not found: No point with id ${MEMORY_ID} found` }, time: 0 }));
    } else if (url.pathname === `${pointsPath}/vectors`) {
      const [point] = body.points as StoredPoint[];
      assert.equal(point.id, storedPoint.id);
      storedPoint.vector = point.vector;
      ok({ operation_id: 5, status: "completed" });
    } else if (url.pathname === `${pointsPath}/payload`) {
      applyPayloadOp(req.method === "PUT" ? "overwrite_payload" : "set_payload", body);
      ok({ operation_id: 2, status: "completed" });
    } else if (url.pathname === `${pointsPath}/payload/delete`) {
      applyPayloadOp("delete_payload", body);
      ok({ operation_id: 3, status: "completed" });
    } else {
      // batch — 연산을 순서대로 적용하고 연산별 결과 배열을 돌려준다
      const operations = body.operations as Array<Record<string, Record<string, unknown>>>;
      for (const operation of operations) {
        const [kind] = Object.keys(operation);
        if (kind === "update_vectors") {
          const update = operation[kind];
          const [point] = update.points as StoredPoint[];
          assert.equal(point.id, storedPoint.id);
          if (matchesFilter(update.update_filter)) storedPoint.vector = point.vector;
        } else {
          applyPayloadOp(kind, operation[kind]);
        }
      }
      ok(operations.map((_, i) => ({ operation_id: 10 + i, status: "completed" })));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  process.env.HOME = path.join(tmpRoot, "home");
  process.env.QDRANT_URL = `http://127.0.0.1:${address.port}`;
  process.env.COLLECTION_NAME = COLLECTION;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  process.env.EMBEDDING_MODEL = "memory-update-race-test";
  process.env.EMBEDDING_DIMENSIONS = "4";
  process.env.EMBEDDING_TIMEOUT_MS = "2000";
  process.env.ZIME_ASYNC_SYNC = "true";
  process.env.ZIME_JOB_QUEUE_DIR = path.join(tmpRoot, "queue");
  process.env.TYPESENSE_ENABLED = "false";
  process.env.JIRA_MEM_ENABLED = "false";

  ({ memoryUpdate } = await import("../src/tools/memoryUpdate.js"));
  memorySave = await import("../src/tools/memorySave.js");
  jobQueue = await import("../src/services/jobQueue.js");
  qdrant = await import("../src/services/qdrantService.js");
});

beforeEach(() => {
  storedPoint = initialPoint();
  pointDeleted = false;
  writes = [];
  unexpectedRequests = [];
  beforeNextWrite = undefined;
  embeddingUnavailable = false;
  touchHeartbeat();
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  globalThis.fetch = nativeFetch;
  rmSync(tmpRoot, { recursive: true, force: true });
});

/** 동시 soft-delete 를 실제 코드 경로(qdrantService.deleteMemory = set_payload {deletedAt})로 끼워 넣는다 */
function injectConcurrentSoftDelete(): void {
  beforeNextWrite = () => qdrant.deleteMemory(MEMORY_ID);
}

test("큐 경로: 본문 변경 중 끼어든 soft-delete 의 deletedAt 이 남는다 (삭제한 메모리가 되살아나지 않음)", async () => {
  injectConcurrentSoftDelete();
  const response = await memoryUpdate({ store: "general", id: MEMORY_ID, content: "고친 본문", compact: false, waitSync: false });

  assert.equal(response.isError, undefined);
  const body = JSON.parse(response.content[0].text) as Record<string, unknown>;
  assert.equal(body.reembedStatus, "pending", "큐 경로(reembed job 적재)를 탔어야 한다");
  assert.equal(typeof storedPoint.payload.deletedAt, "string", "동시 soft-delete 의 deletedAt 이 update 쓰기로 지워지면 안 된다");
  assert.equal(await qdrant.getMemoryById(MEMORY_ID), null, "soft-delete 된 메모리는 계속 숨겨져야 한다");
  assert.equal(storedPoint.payload.content, "고친 본문");
  assert.equal(storedPoint.payload.legacyKey, "keep-me", "읽은 기존 키는 보존");
  assert.equal(storedPoint.payload.expiresAt, EXPIRES_AT, "본문만 바꾸면 만료 정보는 그대로");
  assert.deepEqual(storedPoint.vector, ORIGINAL_VECTOR, "큐 경로는 벡터를 건드리지 않는다");
  assert.deepEqual(writes.map((w) => w.source), ["concurrent", "update"], "동시 쓰기가 update 쓰기보다 먼저 적용돼야 재현이다");
  assert.deepEqual(unexpectedRequests, []);
});

test("큐 경로 + ttl permanent: 동시 soft-delete 를 보존하면서 expiresAt 은 제거한다 (C2 유지)", async () => {
  injectConcurrentSoftDelete();
  const response = await memoryUpdate({
    store: "general", id: MEMORY_ID, content: "영구 보존 본문", ttl: "permanent", compact: false, waitSync: false,
  });

  assert.equal(response.isError, undefined);
  assert.equal(typeof storedPoint.payload.deletedAt, "string", "deletedAt 이 남아야 한다");
  assert.equal("expiresAt" in storedPoint.payload, false, "permanent 전환은 expiresAt 을 지워야 한다(C2)");
  assert.equal(storedPoint.payload.ttl, "permanent");
  assert.equal(storedPoint.payload.status, "draft");
  assert.equal(storedPoint.payload.content, "영구 보존 본문");
  assert.deepEqual(unexpectedRequests, []);
});

test("큐 경로 + published 전환: 동시 soft-delete 를 보존하면서 ttl·expiresAt 은 제거한다 (C2 유지)", async () => {
  injectConcurrentSoftDelete();
  const response = await memoryUpdate({
    store: "general", id: MEMORY_ID, content: "게시 본문", status: "published", compact: false, waitSync: false,
  });

  assert.equal(response.isError, undefined);
  assert.equal(typeof storedPoint.payload.deletedAt, "string", "deletedAt 이 남아야 한다");
  assert.equal(storedPoint.payload.status, "published");
  assert.equal("ttl" in storedPoint.payload, false);
  assert.equal("expiresAt" in storedPoint.payload, false);
  assert.equal(storedPoint.payload.title, "경쟁 테스트 메모", "다른 기존 필드는 보존");
  assert.deepEqual(unexpectedRequests, []);
});

test("큐 경로: 읽은 뒤 동시 writer 가 추가한 새 키도 지우지 않는다", async () => {
  beforeNextWrite = () => qdrant.setMemoryPayload(MEMORY_ID, { enrichedBy: "concurrent-writer" });
  const response = await memoryUpdate({ store: "general", id: MEMORY_ID, content: "병합 본문", compact: false, waitSync: false });

  assert.equal(response.isError, undefined);
  assert.equal(storedPoint.payload.enrichedBy, "concurrent-writer");
  assert.equal(storedPoint.payload.content, "병합 본문");
});

test("큐 경로 요청 형태: 지울 키가 없으면 set_payload 1회, 있으면 batch 1회 [delete_payload, set_payload]", async () => {
  await memoryUpdate({ store: "general", id: MEMORY_ID, content: "본문만", compact: false, waitSync: false });
  assert.deepEqual(
    updateWrites().map((w) => `${w.method} ${w.path}`),
    ["POST /payload"],
    "지울 키가 없으면 이전 큐 경로와 같은 set_payload(병합) 1회여야 한다",
  );
  const allWrites = [...writes];

  for (const [change, expectedKeys] of [
    [{ ttl: "permanent" }, ["expiresAt"]],
    [{ ttl: "0h" }, ["expiresAt"]],
    [{ status: "published" }, ["expiresAt", "ttl"]],
  ] as const) {
    storedPoint = initialPoint();
    writes = [];
    await memoryUpdate({ store: "general", id: MEMORY_ID, content: "전환 본문", ...change, compact: false, waitSync: false });
    allWrites.push(...writes);
    const [write, ...rest] = updateWrites();
    assert.deepEqual(rest, [], `쓰기 요청은 1회여야 한다: ${JSON.stringify(change)}`);
    assert.equal(`${write.method} ${write.path}`, "POST /batch");
    const operations = write.body.operations as Array<Record<string, Record<string, unknown>>>;
    assert.deepEqual(operations.map((op) => Object.keys(op)[0]), ["delete_payload", "set_payload"], "제거가 병합보다 먼저여야 한다");
    assert.deepEqual([...(operations[0].delete_payload.keys as string[])].sort(), expectedKeys);
    const setPayload = operations[1].set_payload.payload as Record<string, unknown>;
    for (const key of [...expectedKeys, "deletedAt"]) {
      assert.equal(key in setPayload, false, `병합 payload 에 ${key} 가 없어야 한다`);
    }
  }
  assert.equal(
    allWrites.some((w) => w.method === "PUT"),
    false,
    "payload 전체 교체(PUT /points/payload)·upsert 를 쓰면 안 된다",
  );
});

test("mergeMemoryPayload: deletedAt·값이 있는 키는 제거 요청에 들어와도 지우지 않는다", async () => {
  storedPoint.payload.deletedAt = "2026-09-30T00:00:00.000Z";
  await qdrant.mergeMemoryPayload(MEMORY_ID, { content: "x", ttl: undefined }, ["deletedAt", "content", "expiresAt", "ttl"]);
  const [batch] = writes;
  assert.equal(`${batch.method} ${batch.path}`, "POST /batch");
  const operations = batch.body.operations as Array<Record<string, Record<string, unknown>>>;
  assert.deepEqual(operations[0].delete_payload.keys, ["expiresAt", "ttl"]);
  assert.equal(storedPoint.payload.deletedAt, "2026-09-30T00:00:00.000Z");
  assert.equal(storedPoint.payload.content, "x");

  writes = [];
  await qdrant.mergeMemoryPayload(MEMORY_ID, { content: "y" }, ["deletedAt"]);
  assert.deepEqual(
    writes.map((w) => `${w.method} ${w.path}`),
    ["POST /payload"],
    "지울 키가 deletedAt 뿐이면 제거 없이 병합 1회",
  );
  assert.equal(storedPoint.payload.deletedAt, "2026-09-30T00:00:00.000Z");
});

/** 동시 writer 가 넣는 만료 시각 (update 가 payload 를 읽은 뒤에 들어온다) */
const CONCURRENT_EXPIRES_AT = "2026-10-02T00:00:00.000Z";

test("큐 경로: 읽은 뒤 동시 writer 가 expiresAt 을 넣어도 permanent·0h·published 전환은 지운다 (C2, 요청 의도 기준 제거 키)", async () => {
  for (const [change, expectedKeys] of [
    [{ ttl: "permanent" }, ["expiresAt"]],
    [{ ttl: "0h" }, ["expiresAt"]],
    [{ status: "published" }, ["expiresAt", "ttl"]],
  ] as const) {
    // 읽는 시점에는 ttl·expiresAt 이 없는 draft — 스냅샷 기준으로는 지울 키가 없어 의도 기준 제거 키만 검증된다
    storedPoint = initialPoint();
    delete storedPoint.payload.expiresAt;
    delete storedPoint.payload.ttl;
    writes = [];
    beforeNextWrite = () => qdrant.setMemoryPayload(MEMORY_ID, { ttl: "3d", expiresAt: CONCURRENT_EXPIRES_AT });
    const response = await memoryUpdate({ store: "general", id: MEMORY_ID, content: "전환 본문", ...change, compact: false, waitSync: false });

    assert.equal(response.isError, undefined, JSON.stringify(change));
    assert.equal(
      "expiresAt" in storedPoint.payload,
      false,
      `${JSON.stringify(change)}: 동시 writer 의 expiresAt 이 남으면 deleteExpiredDrafts 가 이 draft 를 지운다`,
    );
    if ("status" in change) {
      assert.equal(storedPoint.payload.status, "published");
      assert.equal("ttl" in storedPoint.payload, false, "published 전환은 동시 writer 의 ttl 도 지운다");
    } else {
      assert.equal(storedPoint.payload.ttl, change.ttl);
      assert.equal(storedPoint.payload.status, "draft");
    }
    // 스냅샷에 없던 키도 의도로 지운다 — 요청은 batch 1회이고 없는 키의 delete_payload 는 무해하다
    const [write, ...rest] = updateWrites();
    assert.deepEqual(rest, [], `쓰기 요청은 1회여야 한다: ${JSON.stringify(change)}`);
    assert.equal(`${write.method} ${write.path}`, "POST /batch");
    const operations = write.body.operations as Array<Record<string, Record<string, unknown>>>;
    assert.deepEqual([...(operations[0].delete_payload.keys as string[])].sort(), expectedKeys);
    assert.deepEqual(unexpectedRequests, []);
  }
});

test("큐 경로: 읽은 뒤 동시 hard-delete 된 포인트를 되살리지 않는다 (쓰기 실패, 재생성 없음)", async () => {
  for (const [change, expectedWrite] of [
    [{}, "POST /payload"],
    [{ ttl: "permanent" }, "POST /batch"],
  ] as const) {
    storedPoint = initialPoint();
    pointDeleted = false;
    writes = [];
    beforeNextWrite = () => qdrant.hardDeleteMemory(MEMORY_ID);
    await assert.rejects(
      memoryUpdate({ store: "general", id: MEMORY_ID, content: "사라진 본문", ...change, compact: false, waitSync: false }),
      /Not Found/,
      `${JSON.stringify(change)}: 없는 포인트의 payload 쓰기는 404 실패로 끝나야 한다`,
    );
    assert.equal(pointDeleted, true, `${JSON.stringify(change)}: hard-delete 된 포인트가 update 로 다시 생기면 안 된다`);
    assert.deepEqual(
      writes.map((w) => `${w.source} ${w.method} ${w.path}`),
      ["concurrent POST /delete", `update ${expectedWrite}`],
      "재시도·upsert(PUT /points) 같은 재생성 쓰기가 없어야 한다",
    );
    assert.deepEqual(unexpectedRequests, []);
  }
});

test("mergeMemoryPayload: payload 에 deletedAt 이 실려 와도 쓰지 않는다 (deletedAt 은 쓰지도 지우지도 않는다)", async () => {
  // 삭제되지 않은 포인트 — deletedAt 을 실어 보내도 soft-delete 되지 않는다 (set_payload 경로)
  await qdrant.mergeMemoryPayload(MEMORY_ID, { content: "x", deletedAt: "2026-09-30T00:00:00.000Z" }, []);
  let [write] = writes;
  assert.equal(`${write.method} ${write.path}`, "POST /payload");
  assert.equal("deletedAt" in (write.body.payload as Record<string, unknown>), false);
  assert.equal("deletedAt" in storedPoint.payload, false);
  assert.equal(storedPoint.payload.content, "x");

  // 이미 soft-delete 된 포인트 — 다른 deletedAt 으로 덮어쓰지도 않는다 (batch 경로)
  storedPoint.payload.deletedAt = "2026-09-29T00:00:00.000Z";
  writes = [];
  await qdrant.mergeMemoryPayload(MEMORY_ID, { content: "y", deletedAt: "2026-10-01T00:00:00.000Z", ttl: undefined }, ["ttl"]);
  [write] = writes;
  assert.equal(`${write.method} ${write.path}`, "POST /batch");
  const operations = write.body.operations as Array<Record<string, Record<string, unknown>>>;
  assert.equal("deletedAt" in (operations[1].set_payload.payload as Record<string, unknown>), false);
  assert.equal(storedPoint.payload.deletedAt, "2026-09-29T00:00:00.000Z");
  assert.equal(storedPoint.payload.content, "y");
});

test("큐 DB가 열리지 않아도 일반 메모 저장과 수정은 실제 벡터를 기록한다", async () => {
  const originalQueue = process.env.ZIME_JOB_QUEUE_DIR;
  const brokenQueue = path.join(tmpRoot, "broken-queue");
  mkdirSync(path.join(brokenQueue, "jobs.sqlite"), { recursive: true });
  writeFileSync(path.join(brokenQueue, "heartbeat.json"), "{}");
  jobQueue._resetForTest();
  process.env.ZIME_JOB_QUEUE_DIR = brokenQueue;
  try {
    const updated = await memoryUpdate({
      store: "general", id: MEMORY_ID, content: "queue fallback update", compact: true, waitSync: true,
    });
    assert.equal(updated.isError, undefined);
    assert.equal(JSON.parse(updated.content[0].text).reembedStatus, "synced");
    assert.equal(storedPoint.payload.content, "queue fallback update");
    assert.equal(storedPoint.payload.embed_status, "synced");
    assert.deepEqual(storedPoint.vector, FALLBACK_VECTOR);

    const saved = await memorySave.memorySave(
      memorySave.memorySaveSchema.parse({ content: "queue fallback save", compact: true, waitSync: true }),
    );
    assert.equal(saved.isError, undefined);
    assert.equal(JSON.parse(saved.content[0].text).reembedStatus, "synced");
    assert.equal(storedPoint.payload.content, "queue fallback save");
    assert.equal(storedPoint.payload.embed_status, "synced");
    assert.deepEqual(storedPoint.vector, FALLBACK_VECTOR);
    assert.deepEqual(unexpectedRequests, []);

    embeddingUnavailable = true;
    const failed = await memoryUpdate({
      store: "general", id: storedPoint.id, content: "queue and embedding unavailable", compact: true, waitSync: true,
    });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /검색용 임베딩에 실패/);
    assert.equal(storedPoint.payload.content, "queue and embedding unavailable");
    assert.equal(storedPoint.payload.embed_status, "failed");
  } finally {
    jobQueue._resetForTest();
    if (originalQueue === undefined) delete process.env.ZIME_JOB_QUEUE_DIR;
    else process.env.ZIME_JOB_QUEUE_DIR = originalQueue;
  }
});
