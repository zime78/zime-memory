/**
 * 2026-10-04 운영 전수 테스트 결함(D2·D4·D6·D7·D8) 회귀 테스트 — 도구 핸들러 단위
 *
 * 결함 (근거: .omc/verification/2026-10-04/fulltest/README.md §7.1):
 *  - D2: images/files soft-delete 가 MinIO 객체를 즉시 지워, restore-item 뒤 download 가 "The specified key does not exist."
 *        로 실패했다. 객체는 영구 삭제 경로(hard-purge·보존 기간 purge)에서만 지워져야 한다. bulk-delete 는 운영 동작
 *        (객체를 남김 — pre-bulk-delete 스냅샷 복구 경로 보존)을 그대로 둔다(리뷰 1차 결정).
 *  - hard-purge: Qdrant 영구 삭제가 실패하면 객체를 지우지 않는다(리뷰 1차 지적 — 기존 결함).
 *  - D4: 존재하지 않는 ID 의 hard-purge 가 success:false 인데 isError 가 아니라 exit 0 이었다.
 *  - D6: count(store all)가 Qdrant 원시 pointsCount 를 써서 soft-delete 포인트를 포함했다(group-by 도 같다).
 *  - D7: images/files 는 update 로 검색 텍스트(description)를 바꿀 방법이 없었다.
 *  - D8: update·delete 의 store 불일치가 throw → API HTTP 500 handler_threw 로 나갔다.
 *
 * 전략: node:http 로 Qdrant(포인트 상태를 메모리에 두는 최소 구현)·임베딩·jira-mem-api 를 흉내 내고,
 * MinIO 는 minio Client.prototype 메서드를 mock 해 네트워크 없이 객체 저장소를 흉내 낸다.
 * env 는 모듈 import 전에 고정한다 — 실서비스·실데이터에 닿지 않는다.
 */
import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetch as undiciFetch } from "undici";
import { Client as MinioClient } from "minio";

const COLLECTION = "store_lifecycle_regressions";
const IMAGES_BUCKET = "zime-memory-images";
const FILES_BUCKET = "zime-memory-files";
const GENERAL_ID = "11111111-1111-4111-8111-111111111111";
const IMAGE_ID = "22222222-2222-4222-8222-222222222222";
const FILE_ID = "33333333-3333-4333-8333-333333333333";
const GENERAL_ID_2 = "66666666-6666-4666-8666-666666666666";
const FAKE_ID = "00000000-0000-4000-8000-0000000c0de1";
const ORIGINAL_BYTES = Buffer.from("zime-memory D2 회귀 원본 바이트\n", "utf8");
const OLD_DELETED_AT = "2020-01-01T00:00:00.000Z";

type StoredPoint = { id: string; vector: number[]; payload: Record<string, unknown> };
type Condition = {
  key?: string;
  match?: { value?: unknown; any?: unknown[] };
  range?: { lt?: string; lte?: string; gt?: string; gte?: string };
  is_empty?: { key: string };
};
type Filter = { must?: Condition[]; must_not?: Condition[] } | undefined;

/** Qdrant 스텁 포인트 상태 */
const points = new Map<string, StoredPoint>();
/** MinIO 모의 객체 저장소 — `${bucket}/${key}` → 바이트 */
const objects = new Map<string, Buffer>();
/** removeObject 호출 기록 — `${bucket}/${key}` */
const removedObjects: string[] = [];
/** Qdrant 스텁이 받은 쓰기 요청 기록 — "METHOD /path" */
const qdrantWrites: string[] = [];
/** 임베딩 스텁이 받은 입력 텍스트 */
const embeddingInputs: string[] = [];
/** jira-mem hard-purge 스텁 응답 내부 객체 */
let jiraHardPurgeInner: Record<string, unknown> = { success: false, errors: ["not found in Qdrant"] };
/** true 면 Qdrant point 삭제 요청을 500 으로 실패시킨다 (hard-purge 순서 검증용) */
let failQdrantPointDelete = false;

let server: Server;
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-store-lifecycle-"));
const nativeFetch = globalThis.fetch;

let memoryDelete: typeof import("../src/tools/memoryDelete.js").memoryDelete;
let memoryRestore: typeof import("../src/tools/memoryRestore.js").memoryRestore;
let memoryDownload: typeof import("../src/tools/memoryDownload.js").memoryDownload;
let memoryHardPurge: typeof import("../src/tools/memoryHardPurge.js").memoryHardPurge;
let memoryCount: typeof import("../src/tools/memoryCount.js").memoryCount;
let memoryUpdateSchema: typeof import("../src/tools/memoryUpdate.js").memoryUpdateSchema;
let memoryUpdate: typeof import("../src/tools/memoryUpdate.js").memoryUpdate;
let purgeExpiredQdrantDeletes: typeof import("../src/services/qdrantService.js").purgeExpiredQdrantDeletes;
let classifyConnectionError: typeof import("../src/cli/exitCodes.js").classifyConnectionError;
let config: typeof import("../src/config.js").config;

/**
 * Qdrant 필터 조건 1개를 payload 에 평가한다 (스텁이 쓰는 최소 구현 — match.value/any, range, is_empty).
 *
 * @param payload - 포인트 payload
 * @param c - 조건
 */
function evalCondition(payload: Record<string, unknown>, c: Condition): boolean {
  if (c.is_empty) {
    const v = payload[c.is_empty.key];
    return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
  }
  const v = payload[c.key ?? ""];
  if (c.match) {
    if (c.match.any) {
      return Array.isArray(v) ? v.some((x) => c.match!.any!.includes(x)) : c.match.any.includes(v);
    }
    return Array.isArray(v) ? v.includes(c.match.value) : v === c.match.value;
  }
  if (c.range) {
    if (typeof v !== "string") return false;
    if (c.range.lt !== undefined && !(v < c.range.lt)) return false;
    if (c.range.lte !== undefined && !(v <= c.range.lte)) return false;
    if (c.range.gt !== undefined && !(v > c.range.gt)) return false;
    if (c.range.gte !== undefined && !(v >= c.range.gte)) return false;
    return true;
  }
  return false;
}

/**
 * Qdrant 필터(must/must_not)를 payload 에 평가한다.
 *
 * @param payload - 포인트 payload
 * @param filter - Qdrant 필터 (없으면 전부 통과)
 */
function matches(payload: Record<string, unknown>, filter: Filter): boolean {
  if (!filter) return true;
  return (filter.must ?? []).every((c) => evalCondition(payload, c)) &&
    !(filter.must_not ?? []).some((c) => evalCondition(payload, c));
}

/**
 * 요청 본문 JSON 을 읽는다 (본문이 없으면 빈 객체).
 *
 * @param req - 들어온 요청
 */
async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

/**
 * Qdrant 형식 성공 응답을 보낸다.
 *
 * @param res - 응답 객체
 * @param result - result 필드
 */
function ok(res: ServerResponse, result: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ result, status: "ok", time: 0 }));
}

/**
 * 테스트 포인트를 시드한다.
 *
 * @param id - 포인트 ID
 * @param payload - payload (store 등)
 */
function seed(id: string, payload: Record<string, unknown>): void {
  points.set(id, { id, vector: [1, 0, 0, 0], payload: structuredClone(payload) });
}

/**
 * images/files 포인트와 그 MinIO 객체를 함께 시드한다.
 *
 * @param id - 포인트 ID
 * @param store - images 또는 files
 * @param extra - 추가 payload (tags·deletedAt 등)
 * @returns 객체 위치 `${bucket}/${key}`
 */
function seedBinary(id: string, store: "images" | "files", extra: Record<string, unknown> = {}): string {
  const bucket = store === "images" ? IMAGES_BUCKET : FILES_BUCKET;
  const objectKey = `${id}${store === "images" ? ".png" : ".txt"}`;
  seed(id, {
    content: "원래 설명",
    description: "원래 설명",
    title: `${id}.bin`,
    originalName: `${id}.bin`,
    tags: [],
    category: "reference",
    priority: "medium",
    status: "published",
    store,
    bucket,
    objectKey,
    mimeType: "text/plain",
    fileSize: ORIGINAL_BYTES.length,
    createdAt: "2026-10-04T00:00:00.000Z",
    updatedAt: "2026-10-04T00:00:00.000Z",
    ...extra,
  });
  objects.set(`${bucket}/${objectKey}`, Buffer.from(ORIGINAL_BYTES));
  return `${bucket}/${objectKey}`;
}

/**
 * ToolResponse 의 JSON 본문을 파싱한다.
 *
 * @param resp - 도구 핸들러 응답
 */
function body(resp: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(resp.content[0].text) as Record<string, unknown>;
}

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const base = `/collections/${COLLECTION}`;
    const json = await readJson(req);

    if (req.method === "POST" && p === "/v1/embeddings") {
      const input = json.input as string[];
      embeddingInputs.push(...input);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [0, 2, 0, 0] }] }));
      return;
    }
    if (req.method === "POST" && p === "/tools/memory_hard_purge") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(jiraHardPurgeInner) }] }));
      return;
    }
    if (req.method === "GET" && p === base) {
      /* 원시 pointsCount 는 휴지통 포인트를 포함한다 (D6 대조값) */
      ok(res, { status: "green", points_count: points.size, segments_count: 1 });
      return;
    }
    if (req.method === "POST" && p === `${base}/points`) {
      const ids = json.ids as string[];
      ok(res, ids.filter((id) => points.has(id)).map((id) => {
        const pt = points.get(id)!;
        return { id, payload: structuredClone(pt.payload), ...(json.with_vector ? { vector: [...pt.vector] } : {}) };
      }));
      return;
    }
    if (req.method === "PUT" && p === `${base}/points`) {
      qdrantWrites.push(`PUT ${p}`);
      for (const pt of json.points as StoredPoint[]) points.set(String(pt.id), structuredClone(pt));
      ok(res, { operation_id: 1, status: "completed" });
      return;
    }
    if (req.method === "POST" && p === `${base}/points/payload`) {
      qdrantWrites.push(`POST ${p}`);
      for (const id of json.points as string[]) {
        const pt = points.get(id);
        if (pt) Object.assign(pt.payload, json.payload as Record<string, unknown>);
      }
      ok(res, { operation_id: 1, status: "completed" });
      return;
    }
    if (req.method === "POST" && p === `${base}/points/payload/delete`) {
      qdrantWrites.push(`POST ${p}`);
      for (const id of json.points as string[]) {
        const pt = points.get(id);
        if (pt) for (const key of json.keys as string[]) delete pt.payload[key];
      }
      ok(res, { operation_id: 1, status: "completed" });
      return;
    }
    if (req.method === "POST" && p === `${base}/points/delete`) {
      qdrantWrites.push(`POST ${p}`);
      if (failQdrantPointDelete) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: { error: "qdrant delete failed" }, time: 0 }));
        return;
      }
      if (Array.isArray(json.points)) {
        for (const id of json.points as string[]) points.delete(id);
      } else {
        for (const [id, pt] of [...points]) if (matches(pt.payload, json.filter as Filter)) points.delete(id);
      }
      ok(res, { operation_id: 1, status: "completed" });
      return;
    }
    if (req.method === "POST" && p === `${base}/points/scroll`) {
      const limit = Number(json.limit ?? 10);
      const hits = [...points.values()].filter((pt) => matches(pt.payload, json.filter as Filter));
      ok(res, {
        points: hits.slice(0, limit).map((pt) => ({ id: pt.id, payload: structuredClone(pt.payload) })),
        next_page_offset: null,
      });
      return;
    }
    if (req.method === "POST" && p === `${base}/points/count`) {
      ok(res, { count: [...points.values()].filter((pt) => matches(pt.payload, json.filter as Filter)).length });
      return;
    }
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: { error: `unexpected ${req.method} ${p}` }, time: 0 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const stubUrl = `http://127.0.0.1:${address.port}`;

  process.env.QDRANT_URL = stubUrl;
  process.env.COLLECTION_NAME = COLLECTION;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_BASE_URL = `${stubUrl}/v1`;
  process.env.EMBEDDING_MODEL = "store-lifecycle-test";
  process.env.EMBEDDING_DIMENSIONS = "4";
  process.env.EMBEDDING_TIMEOUT_MS = "2000";
  process.env.ZIME_ASYNC_SYNC = "false";
  process.env.TYPESENSE_ENABLED = "false";
  process.env.CACHE_ENABLED = "false";
  process.env.JIRA_MEM_ENABLED = "false";
  process.env.JIRA_MEM_URL = stubUrl;
  process.env.JIRA_MEM_API_KEY = "";
  process.env.VAULTWARDEN_ENABLED = "false";
  process.env.MINIO_ENDPOINT = "127.0.0.1";
  process.env.MINIO_PORT = "1";
  process.env.MINIO_ACCESS_KEY = "test-access";
  process.env.MINIO_SECRET_KEY = "test-secret";
  process.env.MINIO_IMAGES_BUCKET = IMAGES_BUCKET;
  process.env.MINIO_FILES_BUCKET = FILES_BUCKET;
  process.env.ZIME_ENCRYPTION_KEY = "";
  process.env.SQLCIPHER_DB_PATH = path.join(tmpRoot, "secrets.db");
  process.env.ZIME_SAFETY_BACKUP_DIR = path.join(tmpRoot, "safety-backups");
  delete process.env.ZIME_REMOTE;

  /* MinIO — 네트워크 없이 객체 저장소를 흉내 낸다 (initMinio 의 bucketExists·setObjectLockConfig 포함) */
  const proto = MinioClient.prototype;
  mock.method(proto, "bucketExists", async () => true);
  mock.method(proto, "setObjectLockConfig", async () => undefined);
  mock.method(proto, "removeObject", async (bucket: string, key: string) => {
    removedObjects.push(`${bucket}/${key}`);
    objects.delete(`${bucket}/${key}`);
  });
  mock.method(proto, "getObject", async (bucket: string, key: string) => {
    const data = objects.get(`${bucket}/${key}`);
    if (!data) throw new Error("The specified key does not exist.");
    return Readable.from([data]);
  });
  mock.method(proto, "presignedGetObject", async (bucket: string, key: string) => `http://zime-memory-minio:9000/${bucket}/${key}?sig=x`);

  ({ memoryDelete } = await import("../src/tools/memoryDelete.js"));
  ({ memoryRestore } = await import("../src/tools/memoryRestore.js"));
  ({ memoryDownload } = await import("../src/tools/memoryDownload.js"));
  ({ memoryHardPurge } = await import("../src/tools/memoryHardPurge.js"));
  ({ memoryCount } = await import("../src/tools/memoryCount.js"));
  ({ memoryUpdateSchema, memoryUpdate } = await import("../src/tools/memoryUpdate.js"));
  ({ purgeExpiredQdrantDeletes } = await import("../src/services/qdrantService.js"));
  ({ classifyConnectionError } = await import("../src/cli/exitCodes.js"));
  ({ config } = await import("../src/config.js"));
  assert.equal(config.qdrant.url, stubUrl);
  /* API 서버는 기동 때 MinIO 를 초기화한다 — 같은 상태에서 검증한다(초기화 전이면 soft-delete 의 객체 삭제가 조용히 실패해 D2 를 놓친다) */
  const { ensureMinioReady } = await import("../src/services/lazyInit.js");
  await ensureMinioReady();
});

beforeEach(() => {
  points.clear();
  objects.clear();
  removedObjects.length = 0;
  qdrantWrites.length = 0;
  embeddingInputs.length = 0;
});

after(async () => {
  mock.restoreAll();
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  globalThis.fetch = nativeFetch;
  rmSync(tmpRoot, { recursive: true, force: true });
});

// ─── D2: soft-delete 는 MinIO 객체를 남기고, 영구 삭제 경로만 지운다 ───

for (const store of ["images", "files"] as const) {
  test(`D2 ${store} soft-delete 는 MinIO 객체를 지우지 않고, restore-item 뒤 download 가 원본 바이트를 돌려준다`, async () => {
    const id = store === "images" ? IMAGE_ID : FILE_ID;
    const objectRef = seedBinary(id, store);

    const del = await memoryDelete({ store, id });
    assert.equal(del.isError, undefined, del.content[0].text);
    assert.ok(points.get(id)?.payload.deletedAt, "soft-delete 는 deletedAt 만 설정한다");
    assert.deepEqual(removedObjects, [], "soft-delete 가 MinIO 객체를 지우면 복원해도 바이너리를 되살릴 수 없다");
    assert.ok(objects.has(objectRef));

    const restored = await memoryRestore({ action: "restore-item", store, id });
    assert.equal(body(restored).restored, true);

    const dl = await memoryDownload({ id, store, urlOnly: false });
    assert.equal(dl.isError, undefined, dl.content[0].text);
    assert.equal(body(dl).data, ORIGINAL_BYTES.toString("base64"), "복원 뒤 download 는 원본 바이트여야 한다");
  });
}

test("D2 hard-purge(영구 삭제)는 soft-delete 된 files 의 MinIO 객체를 지운다", async () => {
  const objectRef = seedBinary(FILE_ID, "files", { deletedAt: "2026-10-05T00:00:00.000Z" });

  const resp = await memoryHardPurge({ id: FILE_ID, confirm: "PURGE", store: "files", alsoDeleteMinioObject: true });
  assert.equal(resp.isError, undefined, resp.content[0].text);
  assert.deepEqual(removedObjects, [objectRef]);
  assert.equal(points.has(FILE_ID), false);
});

test("D2 보존 기간 purge 는 만료된 images/files 포인트의 MinIO 객체도 지우고, 만료 전·general 은 객체를 건드리지 않는다", async () => {
  const expiredImage = seedBinary(IMAGE_ID, "images", { deletedAt: OLD_DELETED_AT });
  const freshFile = seedBinary(FILE_ID, "files", { deletedAt: new Date().toISOString() });
  seed(GENERAL_ID, { content: "general", store: "general", deletedAt: OLD_DELETED_AT });

  const purged = await purgeExpiredQdrantDeletes(30);
  assert.equal(purged, 2, "만료된 image·general 2건");
  assert.deepEqual(removedObjects, [expiredImage], "만료된 images 객체만 지운다(orphan 방지)");
  assert.ok(objects.has(freshFile), "보존 기간 안의 files 객체는 남는다");
  assert.ok(points.has(FILE_ID));
  assert.equal(points.has(IMAGE_ID), false);
  assert.equal(points.has(GENERAL_ID), false);
});

test("hard-purge: Qdrant 영구 삭제가 실패하면 MinIO 객체를 지우지 않는다 (메타데이터만 남고 바이너리가 사라지는 일 방지)", async () => {
  const objectRef = seedBinary(FILE_ID, "files", { deletedAt: "2026-10-05T00:00:00.000Z" });
  failQdrantPointDelete = true;
  try {
    const resp = await memoryHardPurge({ id: FILE_ID, confirm: "PURGE", store: "files", alsoDeleteMinioObject: true });
    assert.equal(resp.isError, true, "Qdrant 삭제 실패는 성공으로 보고하면 안 된다");
    assert.deepEqual(removedObjects, [], "Qdrant 포인트가 남았는데 객체를 지우면 복원해도 download 가 실패한다");
    assert.ok(objects.has(objectRef));
    assert.ok(points.has(FILE_ID));
  } finally {
    failQdrantPointDelete = false;
  }
});

// ─── D4: hard-purge not-found → errorResponse(exit 1) ───

for (const store of ["general", "images", "files"] as const) {
  test(`D4 hard-purge 미존재 ID(--store ${store}) → isError — get/delete/update 와 같은 not-found 종료 코드 1`, async () => {
    const resp = await memoryHardPurge({ id: FAKE_ID, confirm: "PURGE", store, alsoDeleteMinioObject: true });
    assert.equal(resp.isError, true, "not-found 는 errorResponse 여야 exit 1 이 된다");
    assert.match(String(body(resp).error), /찾을 수 없습니다/);
    assert.equal(classifyConnectionError(resp.content[0].text), false, "not-found 문구가 연결 실패(exit 3)로 분류되면 안 된다");
    assert.deepEqual(qdrantWrites, [], "없는 대상에 삭제 요청을 보내지 않는다");
  });
}

test("D4 jira hard-purge 가 success:false 면 isError (exit 1)", async () => {
  const saved = { enabled: config.jiraMem.enabled, apiKey: config.jiraMem.apiKey };
  config.jiraMem.enabled = true;
  config.jiraMem.apiKey = "test-jira-key";
  jiraHardPurgeInner = { success: false, id: FAKE_ID, errors: [`not found in Qdrant (id=${FAKE_ID})`] };
  try {
    const resp = await memoryHardPurge({ id: FAKE_ID, confirm: "PURGE", store: "jira", alsoDeleteMinioObject: true });
    assert.equal(resp.isError, true);
    assert.equal(classifyConnectionError(resp.content[0].text), false, "jira not-found 가 exit 3 으로 분류되면 안 된다");
    assert.match(String(body(resp).error), new RegExp(`not found \\(id=${FAKE_ID}\\)`), "jira-mem errors 상세는 문구만 정규화해 보존한다");

    /* 신규 jira-mem 은 not-found 를 isError {success:false, error} 로 돌려준다 — error 상세도 보존한다 */
    jiraHardPurgeInner = { success: false, error: `메모리를 찾을 수 없습니다 (ID: ${FAKE_ID})` };
    const resp2 = await memoryHardPurge({ id: FAKE_ID, confirm: "PURGE", store: "jira", alsoDeleteMinioObject: true });
    assert.equal(resp2.isError, true);
    assert.match(String(body(resp2).error), /메모리를 찾을 수 없습니다/);
  } finally {
    config.jiraMem.enabled = saved.enabled;
    config.jiraMem.apiKey = saved.apiKey;
  }
});

// ─── D6: count(all) 은 soft-delete 포인트를 뺀다 ───

/** general 활성 2 · general 휴지통 1 · images 활성 1 · files 휴지통 1 — 원시 pointsCount 5, 활성 3 */
function seedCountFixture(): void {
  seed(GENERAL_ID, { content: "a", store: "general", category: "note", priority: "low", tags: ["t"] });
  seed(GENERAL_ID_2, { content: "b", store: "general", category: "knowledge", priority: "low", tags: ["t"] });
  seed(FAKE_ID, { content: "c", store: "general", category: "note", priority: "low", tags: ["t"], deletedAt: OLD_DELETED_AT });
  seedBinary(IMAGE_ID, "images");
  seedBinary(FILE_ID, "files", { deletedAt: OLD_DELETED_AT });
}

test("D6 count(store all) 은 soft-delete 포인트를 빼고 store 별 count 합과 같다", async () => {
  seedCountFixture();
  const all = body(await memoryCount({ store: "all" }));
  let perStore = 0;
  for (const store of ["general", "images", "files"] as const) {
    perStore += Number(body(await memoryCount({ store })).total);
  }
  assert.equal(perStore, 3, "전제: store 별 count 는 휴지통을 뺀다");
  assert.equal(all.total, 3, `원시 pointsCount(5)가 아니라 활성 포인트 수여야 한다: ${JSON.stringify(all)}`);
  assert.deepEqual(all.byStore, { qdrant: 3, secrets: 0 });
});

for (const groupBy of ["category", "priority", "tags"] as const) {
  test(`D6 count(store all, group-by ${groupBy}) 도 soft-delete 포인트를 뺀다`, async () => {
    seedCountFixture();
    const grouped = body(await memoryCount({ store: "all", groupBy }));
    assert.equal(grouped.total, 3);
    if (groupBy === "category") assert.deepEqual(grouped.breakdown, { note: 1, knowledge: 1, reference: 1 });
    if (groupBy === "tags") assert.deepEqual(grouped.breakdown, { t: 2 });
  });
}

// ─── D7: images/files description 갱신 + 재임베딩 ───

for (const store of ["images", "files"] as const) {
  test(`D7 ${store} update --description 은 description 을 바꾸고 새 텍스트로 재임베딩한다`, async () => {
    const id = store === "images" ? IMAGE_ID : FILE_ID;
    seedBinary(id, store);
    const newText = "해바라기 밭 사진 설명서";

    const resp = await memoryUpdate(memoryUpdateSchema.parse({ store, id, description: newText }));
    assert.equal(resp.isError, undefined, resp.content[0].text);
    assert.equal(points.get(id)?.payload.description, newText);
    assert.ok(embeddingInputs.some((input) => input.includes(newText)), `재임베딩 입력: ${JSON.stringify(embeddingInputs)}`);
    assert.notDeepEqual(points.get(id)?.vector, [1, 0, 0, 0], "벡터가 새 description 기준으로 바뀌어야 검색에 반영된다");
  });
}

test("D7 description 은 images/files 전용 — general·secrets·jira 는 입력 검증 실패(기존 동작 불변)", () => {
  for (const store of ["general", "secrets", "jira"] as const) {
    /* priority 를 함께 줘야 "수정 필드 최소 1개" 검사와 무관하게 description 처리만 본다 */
    const parsed = memoryUpdateSchema.safeParse({ store, id: GENERAL_ID, description: "x", priority: "low" });
    assert.equal(parsed.success, false, `${store}: description 을 조용히 버리면 안 된다`);
  }
  assert.equal(memoryUpdateSchema.safeParse({ store: "files", id: FILE_ID, description: "" }).success, false, "빈 description 거부");
});

// ─── D8: update·delete store 불일치 → errorResponse (HTTP 500 아님) ───

test("D8 update --store images <general id> → errorResponse, 쓰기 없음", async () => {
  seed(GENERAL_ID, { content: "g", store: "general", priority: "medium" });
  for (const args of [{ priority: "low" }, { appendContent: "추가" }] as const) {
    const resp = await memoryUpdate(memoryUpdateSchema.parse({ store: "images", id: GENERAL_ID, ...args }));
    assert.equal(resp.isError, true, "throw 하면 API 가 HTTP 500 handler_threw 로 낸다");
    assert.match(String(body(resp).error), /store mismatch: requested=images, actual=general/);
  }
  assert.deepEqual(qdrantWrites, []);
  assert.equal(points.get(GENERAL_ID)?.payload.priority, "medium");
});

test("D8 delete --store images <general id> → errorResponse, soft-delete 하지 않음", async () => {
  seed(GENERAL_ID, { content: "g", store: "general" });
  const resp = await memoryDelete({ store: "images", id: GENERAL_ID });
  assert.equal(resp.isError, true);
  assert.match(String(body(resp).error), /store mismatch: requested=images, actual=general/);
  assert.equal(points.get(GENERAL_ID)?.payload.deletedAt, undefined);
  assert.deepEqual(qdrantWrites, []);
});

test("D8 download store 불일치는 이미 errorResponse 다 (회귀 고정)", async () => {
  seed(GENERAL_ID, { content: "g", store: "general" });
  seedBinary(IMAGE_ID, "images");
  for (const [id, store] of [[GENERAL_ID, "images"], [IMAGE_ID, "files"]] as const) {
    const resp = await memoryDownload({ id, store, urlOnly: true });
    assert.equal(resp.isError, true);
    assert.match(String(body(resp).error), /store mismatch/);
  }
});
