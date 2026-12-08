import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { fetch as undiciFetch } from "undici";

const MEMORY_ID = "11111111-1111-4111-8111-111111111111";
const COLLECTION = "memory_update_preservation";
const ORIGINAL_CONTENT = "기존 본문";
const ORIGINAL_TAGS = ["legacy", "wiki"];
const ORIGINAL_VECTOR = [1, 0, 0, 0];
const CREATED_AT = "2026-04-19T00:00:00.000Z";
const REEMBED_AT = "2026-09-07T01:02:03.000Z";

type StoredPoint = {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
};

let server: Server;
let storedPoint: StoredPoint;
let memoryUpdate: typeof import("../src/tools/memoryUpdate.js").memoryUpdate;
let unexpectedRequests: string[];
const nativeFetch = globalThis.fetch;

function initialPoint(): StoredPoint {
  return {
    id: MEMORY_ID,
    vector: [...ORIGINAL_VECTOR],
    payload: {
      content: ORIGINAL_CONTENT,
      title: "과거 wiki 메모리",
      tags: [...ORIGINAL_TAGS],
      category: "knowledge",
      priority: "medium",
      source: "migration",
      status: "draft",
      ttl: "3d",
      expiresAt: "2026-09-11T00:00:00.000Z",
      pinned: true,
      sourceType: "wiki",
      obsidianPath: "knowledge/legacy-wiki.md",
      reembedAt: REEMBED_AT,
      preservedMetadata: {
        owner: "legacy-importer",
        revision: 7,
      },
      createdAt: CREATED_AT,
      updatedAt: "2026-09-08T00:00:00.000Z",
      store: "general",
      embed_provider: "openai",
      embed_model: "previous-model",
      embed_dim: 4,
      embed_at: "2026-09-07T01:02:02.000Z",
      embed_schema_version: 2,
      embed_document_prefix_hash: "document-prefix",
      embed_query_prefix_hash: "query-prefix",
      embed_normalization: "l2-v1",
      embed_status: "synced",
    },
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === `/collections/${COLLECTION}/points`) {
      const body = await readJson(req);
      const withVector = body.with_vector === true;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        result: [{
          id: storedPoint.id,
          payload: structuredClone(storedPoint.payload),
          ...(withVector ? { vector: [...storedPoint.vector] } : {}),
        }],
        status: "ok",
        time: 0,
      }));
      return;
    }

    if (req.method === "PUT" && url.pathname === `/collections/${COLLECTION}/points`) {
      const body = await readJson(req);
      const points = body.points as StoredPoint[];
      assert.equal(points.length, 1);
      storedPoint = structuredClone(points[0]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        result: { operation_id: 1, status: "completed" },
        status: "ok",
        time: 0,
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === `/collections/${COLLECTION}/points/payload`) {
      const body = await readJson(req);
      Object.assign(storedPoint.payload, body.payload);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { operation_id: 2, status: "completed" }, status: "ok", time: 0 }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/embeddings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: [{ index: 0, embedding: [2, 0, 0, 0] }],
      }));
      return;
    }

    unexpectedRequests.push(`${req.method} ${url.pathname}`);
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "error", result: null }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  process.env.QDRANT_URL = `http://127.0.0.1:${address.port}`;
  process.env.COLLECTION_NAME = COLLECTION;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_BASE_URL = `http://127.0.0.1:${address.port}/v1`;
  process.env.EMBEDDING_MODEL = "memory-update-test";
  process.env.EMBEDDING_DIMENSIONS = "4";
  process.env.EMBEDDING_TIMEOUT_MS = "2000";
  process.env.ZIME_ASYNC_SYNC = "false";
  process.env.TYPESENSE_ENABLED = "false";
  process.env.JIRA_MEM_ENABLED = "false";

  ({ memoryUpdate } = await import("../src/tools/memoryUpdate.js"));
  const { config } = await import("../src/config.js");
  assert.equal(config.qdrant.url, `http://127.0.0.1:${address.port}`);
});

beforeEach(() => {
  storedPoint = initialPoint();
  unexpectedRequests = [];
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
  });
  globalThis.fetch = nativeFetch;
});

test("general metadata-only update는 기존 payload와 vector를 보존한다", async () => {
  const response = await memoryUpdate({
    store: "general",
    id: MEMORY_ID,
    source: "검증된 이력",
    compact: false,
    waitSync: false,
  });

  assert.equal(response.isError, undefined);
  assert.deepEqual(storedPoint.vector, ORIGINAL_VECTOR);
  assert.equal(storedPoint.payload.content, ORIGINAL_CONTENT);
  assert.deepEqual(storedPoint.payload.tags, ORIGINAL_TAGS);
  assert.equal(storedPoint.payload.pinned, true);
  assert.equal(storedPoint.payload.source, "검증된 이력");
  assert.equal(storedPoint.payload.status, "draft");
  assert.equal(storedPoint.payload.ttl, "3d");
  assert.equal(storedPoint.payload.expiresAt, "2026-09-11T00:00:00.000Z");
  assert.equal(storedPoint.payload.sourceType, "wiki");
  assert.equal(storedPoint.payload.obsidianPath, "knowledge/legacy-wiki.md");
  assert.equal(storedPoint.payload.reembedAt, REEMBED_AT);
  assert.deepEqual(storedPoint.payload.preservedMetadata, {
    owner: "legacy-importer",
    revision: 7,
  });
  assert.equal(storedPoint.payload.createdAt, CREATED_AT);
  assert.deepEqual(unexpectedRequests, []);
});

test("general content/tags 수정과 published 전환은 보존 필드를 유지하고 TTL만 제거한다", async () => {
  const response = await memoryUpdate({
    store: "general",
    id: MEMORY_ID,
    content: "현재 동작을 반영한 본문",
    tags: ["current", "verified"],
    status: "published",
    compact: false,
    waitSync: false,
  });

  assert.equal(response.isError, undefined);
  assert.equal(storedPoint.payload.content, "현재 동작을 반영한 본문");
  assert.deepEqual(storedPoint.payload.tags, ["current", "verified"]);
  assert.equal(storedPoint.payload.pinned, true);
  assert.equal(storedPoint.payload.status, "published");
  assert.equal("ttl" in storedPoint.payload, false);
  assert.equal("expiresAt" in storedPoint.payload, false);
  assert.equal(storedPoint.payload.sourceType, "wiki");
  assert.equal(storedPoint.payload.obsidianPath, "knowledge/legacy-wiki.md");
  assert.equal(storedPoint.payload.reembedAt, REEMBED_AT);
  assert.deepEqual(storedPoint.payload.preservedMetadata, {
    owner: "legacy-importer",
    revision: 7,
  });
  assert.equal(storedPoint.payload.createdAt, CREATED_AT);
  assert.deepEqual(storedPoint.vector, [1, 0, 0, 0]);
  assert.deepEqual(unexpectedRequests, []);
});
