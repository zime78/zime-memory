/**
 * C2 — draft 의 ttl 을 "permanent"/"0h" 로 바꾸면 expiresAt 이 반드시 사라져야 한다.
 *
 * 결함: memoryUpdate 가 permanent/0h 일 때 expiresAt 을 재계산하지 않고 기존 값을 그대로 이월해,
 * 5분 주기 TTL 정리(deleteExpiredDrafts: status=draft AND expiresAt < now)가 "영구 보존"으로 바꾼
 * draft 를 나중에 지웠다. 큐 경로(daemon 활성 + 본문 변경)는 setPayload 병합이라 키를 지우지도 못했다.
 *
 * 검증 (Qdrant 의미를 흉내 낸 가짜 서버 — upsert/set/overwrite/delete payload·batch 를 실제 의미대로 반영):
 *   - 인라인 경로(본문 변경 없음 → upsert): permanent·0h 모두 expiresAt 제거
 *   - 큐 경로(heartbeat 신선 + 본문 변경 → 벡터는 reembed job 이 처리): permanent 전환과 published 전환 모두
 *     저장된 payload 에서 expiresAt(과 published 의 ttl)이 사라지고 벡터는 건드리지 않는다
 *     (병합 set_payload + 지울 키만 delete_payload 를 batch 1회로 — 동시 soft-delete 보존은
 *     memory-update-queue-race.test.ts 가 검증한다, RF8)
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetch as undiciFetch } from "undici";

const MEMORY_ID = "22222222-2222-4222-8222-222222222222";
const COLLECTION = "memory_update_ttl_permanent";
const ORIGINAL_VECTOR = [1, 0, 0, 0];
const EXPIRES_AT = "2026-10-01T00:00:00.000Z";

type StoredPoint = { id: string; vector: number[]; payload: Record<string, unknown> };

let server: Server;
let storedPoint: StoredPoint;
let memoryUpdate: typeof import("../src/tools/memoryUpdate.js").memoryUpdate;
let unexpectedRequests: string[];
const nativeFetch = globalThis.fetch;
/** HOME·큐 디렉터리를 격리하는 임시 루트 (heartbeat.json 과 jobs.sqlite 가 공유 queue 에만 생긴다) */
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-update-ttl-"));
const heartbeatPath = path.join(tmpRoot, "queue", "heartbeat.json");

/** 만료 예정 draft 초기 포인트 */
function initialPoint(): StoredPoint {
  return {
    id: MEMORY_ID,
    vector: [...ORIGINAL_VECTOR],
    payload: {
      content: "만료 예정 초안",
      title: "draft 메모",
      tags: ["draft"],
      category: "note",
      priority: "medium",
      status: "draft",
      ttl: "3d",
      expiresAt: EXPIRES_AT,
      createdAt: "2026-09-28T00:00:00.000Z",
      updatedAt: "2026-09-28T00:00:00.000Z",
      store: "general",
      embed_status: "synced",
    },
  };
}

/**
 * 요청 본문 JSON 을 읽는다 (테스트 헬퍼).
 *
 * @param req - 가짜 Qdrant 가 받은 요청
 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

/** Qdrant 의 JSON 직렬화처럼 undefined 값 키를 떨군 사본을 만든다 */
function dropUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
}

/** daemon heartbeat 를 지금 시각으로 갱신한다 — isDaemonAlive() 를 true 로 만들어 큐 경로를 탄다 */
function touchHeartbeat(): void {
  mkdirSync(path.dirname(heartbeatPath), { recursive: true });
  writeFileSync(heartbeatPath, JSON.stringify({ pid: process.pid, ts: Date.now() }));
}

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ok = (result: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result, status: "ok", time: 0 }));
    };
    const pointsPath = `/collections/${COLLECTION}/points`;

    // retrieve
    if (req.method === "POST" && url.pathname === pointsPath) {
      const body = await readJson(req);
      ok([{
        id: storedPoint.id,
        payload: structuredClone(storedPoint.payload),
        ...(body.with_vector === true ? { vector: [...storedPoint.vector] } : {}),
      }]);
      return;
    }
    // upsert — 포인트 전체(벡터+payload) 교체
    if (req.method === "PUT" && url.pathname === pointsPath) {
      const body = await readJson(req);
      const points = body.points as StoredPoint[];
      storedPoint = structuredClone(points[0]);
      ok({ operation_id: 1, status: "completed" });
      return;
    }
    // set_payload — 병합 (키 삭제 불가)
    if (req.method === "POST" && url.pathname === `${pointsPath}/payload`) {
      const body = await readJson(req);
      storedPoint.payload = { ...storedPoint.payload, ...dropUndefined(body.payload as Record<string, unknown>) };
      ok({ operation_id: 2, status: "completed" });
      return;
    }
    // overwrite_payload — payload 전체 교체 (벡터 유지)
    if (req.method === "PUT" && url.pathname === `${pointsPath}/payload`) {
      const body = await readJson(req);
      storedPoint.payload = dropUndefined(body.payload as Record<string, unknown>);
      ok({ operation_id: 3, status: "completed" });
      return;
    }
    // delete_payload — 지정 키 제거
    if (req.method === "POST" && url.pathname === `${pointsPath}/payload/delete`) {
      const body = await readJson(req);
      for (const key of body.keys as string[]) delete storedPoint.payload[key];
      ok({ operation_id: 4, status: "completed" });
      return;
    }
    // batch — 연산을 순서대로 적용한다 (큐 경로의 [delete_payload, set_payload])
    if (req.method === "POST" && url.pathname === `${pointsPath}/batch`) {
      const body = await readJson(req);
      const operations = body.operations as Array<Record<string, Record<string, unknown>>>;
      for (const operation of operations) {
        const [kind] = Object.keys(operation);
        const op = operation[kind];
        if (kind === "set_payload") {
          storedPoint.payload = { ...storedPoint.payload, ...dropUndefined(op.payload as Record<string, unknown>) };
        } else if (kind === "delete_payload") {
          for (const key of op.keys as string[]) delete storedPoint.payload[key];
        } else {
          unexpectedRequests.push(`batch ${kind}`);
        }
      }
      ok(operations.map((_, i) => ({ operation_id: 5 + i, status: "completed" })));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/embeddings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [2, 0, 0, 0] }] }));
      return;
    }
    unexpectedRequests.push(`${req.method} ${url.pathname}`);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "error", result: null }));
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
  process.env.EMBEDDING_MODEL = "memory-update-ttl-test";
  process.env.EMBEDDING_DIMENSIONS = "4";
  process.env.EMBEDDING_TIMEOUT_MS = "2000";
  process.env.ZIME_ASYNC_SYNC = "true";
  process.env.ZIME_JOB_QUEUE_DIR = path.join(tmpRoot, "queue");
  process.env.TYPESENSE_ENABLED = "false";
  process.env.JIRA_MEM_ENABLED = "false";

  ({ memoryUpdate } = await import("../src/tools/memoryUpdate.js"));
});

beforeEach(() => {
  storedPoint = initialPoint();
  unexpectedRequests = [];
  rmSync(heartbeatPath, { force: true });
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  globalThis.fetch = nativeFetch;
  rmSync(tmpRoot, { recursive: true, force: true });
});

for (const ttl of ["permanent", "0h"] as const) {
  test(`인라인 경로: draft 의 ttl 을 ${ttl} 로 바꾸면 expiresAt 이 사라진다`, async () => {
    const response = await memoryUpdate({ store: "general", id: MEMORY_ID, ttl, compact: false, waitSync: false });

    assert.equal(response.isError, undefined);
    assert.equal(storedPoint.payload.status, "draft");
    assert.equal(storedPoint.payload.ttl, ttl);
    assert.equal("expiresAt" in storedPoint.payload, false, "만료 없음 전환 후 expiresAt 이 남으면 TTL 정리가 삭제한다");
    assert.deepEqual(storedPoint.vector, ORIGINAL_VECTOR, "메타데이터만 바꾸면 벡터는 그대로여야 한다");
    assert.deepEqual(unexpectedRequests, []);
  });
}

test("큐 경로: 본문 변경 + ttl permanent 도 저장된 payload 에서 expiresAt 을 제거한다", async () => {
  touchHeartbeat();
  const response = await memoryUpdate({
    store: "general",
    id: MEMORY_ID,
    content: "영구 보존으로 바꾼 본문",
    ttl: "permanent",
    compact: false,
    waitSync: false,
  });

  assert.equal(response.isError, undefined);
  const body = JSON.parse(response.content[0].text) as Record<string, unknown>;
  assert.equal(body.reembedStatus, "pending", "큐 경로(reembed job 적재)를 탔어야 한다");
  assert.equal(storedPoint.payload.content, "영구 보존으로 바꾼 본문");
  assert.equal(storedPoint.payload.ttl, "permanent");
  assert.equal("expiresAt" in storedPoint.payload, false, "큐 경로도 expiresAt 을 지워야 한다");
  assert.equal(storedPoint.payload.embed_status, "pending");
  assert.deepEqual(storedPoint.vector, ORIGINAL_VECTOR, "큐 경로는 벡터를 건드리지 않는다");
  assert.deepEqual(unexpectedRequests, []);
});

test("큐 경로: 본문 변경 + published 전환도 ttl·expiresAt 을 저장소에서 제거한다", async () => {
  touchHeartbeat();
  const response = await memoryUpdate({
    store: "general",
    id: MEMORY_ID,
    content: "게시로 전환한 본문",
    status: "published",
    compact: false,
    waitSync: false,
  });

  assert.equal(response.isError, undefined);
  assert.equal(storedPoint.payload.status, "published");
  assert.equal("ttl" in storedPoint.payload, false);
  assert.equal("expiresAt" in storedPoint.payload, false);
  assert.equal(storedPoint.payload.title, "draft 메모", "다른 기존 필드는 보존");
  assert.deepEqual(unexpectedRequests, []);
});
