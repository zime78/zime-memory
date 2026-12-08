import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { QdrantClient } from "@qdrant/js-client-rest";

/** 이 호환성 테스트가 요청을 보내는 로컬 Qdrant 주소 */
const QDRANT_URL = "http://127.0.0.1:6333";

/**
 * 설정된 Qdrant 에 TCP 연결이 되는지 짧게 확인한다 (HTTP 요청은 보내지 않는다).
 *
 * @param url - Qdrant URL (호스트·포트만 사용)
 * @param timeoutMs - 연결 대기 상한 (밀리초)
 * @returns 연결되면 true, 거부·timeout 이면 false
 */
function canConnect(url: string, timeoutMs = 500): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname, port: Number(port) });
    // 결과 확정 후 소켓을 닫는다 — connect/error/timeout 중 먼저 온 쪽이 결과를 정한다
    const finish = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

test("Node 26에서 Qdrant SDK dispatcher가 로컬 Qdrant 요청을 정상 처리한다", { timeout: 5_000 }, async (t) => {
  // 라이브 Qdrant 가 없는 환경(격리 실행·CI)에서는 건너뛴다 — 필수 검증이면 ZIME_REQUIRE_QDRANT=1 로 강제 실행
  if (process.env.ZIME_REQUIRE_QDRANT !== "1" && !(await canConnect(QDRANT_URL))) {
    t.skip(`${QDRANT_URL} Qdrant 에 TCP 연결할 수 없어 건너뜁니다 (강제 실행: ZIME_REQUIRE_QDRANT=1)`);
    return;
  }

  const client = new QdrantClient({
    url: QDRANT_URL,
    checkCompatibility: false,
    timeout: 3_000,
  });

  const result = await client.getCollections();
  assert.ok(Array.isArray(result.collections));
});

test("Qdrant는 오래된 임베딩을 거절하고 휴지통 메모의 임베딩은 복원할 때까지 보존한다", {
  timeout: 10_000,
  skip: process.env.ZIME_REQUIRE_QDRANT !== "1" && "임시 Qdrant 인스턴스에서만 실행",
}, async () => {
  const collection = `embedding_guard_${randomUUID()}`;
  process.env.QDRANT_URL = QDRANT_URL;
  process.env.COLLECTION_NAME = collection;
  const { commitMemoryEmbedding, getMemoryById, replaceMemoryIfUnchanged } = await import("../src/services/qdrantService.js");
  const client = new QdrantClient({ url: QDRANT_URL, checkCompatibility: false });
  const id = randomUUID();
  const old = { content: "previous text", title: "note", embed_status: "pending" };
  const latest = { ...old, content: "current text", embed_status: "synced" };
  await client.createCollection(collection, { vectors: { size: 2, distance: "Dot" } });
  try {
    await client.upsert(collection, { points: [{ id, vector: [1, 0], payload: old }] });
    const snapshot = (await getMemoryById(id))?.payload;
    assert.ok(snapshot);
    await client.upsert(collection, { points: [{ id, vector: [0, 1], payload: latest }] });
    assert.equal(await commitMemoryEmbedding(id, [1, 0], snapshot), false);
    let point = await getMemoryById(id, true);
    assert.deepEqual(point?.vector, [0, 1]);
    assert.equal(point?.payload?.embed_status, "synced");
    assert.equal(point?.payload?.content, latest.content);
    const beforeDelete = point?.payload;
    assert.ok(beforeDelete);
    const inlineUpdate = {
      content: "inline update", title: "note",
      category: "note", priority: "medium", createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), embed_revision: randomUUID(),
    } as const;

    await client.setPayload(collection, {
      points: [id],
      payload: { deletedAt: new Date().toISOString(), embed_status: "pending" },
    });
    assert.equal(await replaceMemoryIfUnchanged(id, [2, 0], { ...inlineUpdate, tags: [] }, beforeDelete), false);
    assert.equal(await commitMemoryEmbedding(id, [0, 2], latest), true);
    assert.equal(await getMemoryById(id), null);
    await client.deletePayload(collection, { points: [id], keys: ["deletedAt"] });
    point = await getMemoryById(id, true);
    assert.deepEqual(point?.vector, [0, 2]);
    assert.equal(point?.payload?.embed_status, "synced");
  } finally {
    await client.deleteCollection(collection);
  }
});
