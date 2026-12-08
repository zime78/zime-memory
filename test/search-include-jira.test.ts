/**
 * memory_search includeJira — jira-mem federated 병합 on/off (API·로컬 핸들러)
 *
 * 검증 범위:
 *  - 스키마: includeJira 기본값 true(기존 호출자 동작 유지), boolean 이 아닌 값은 검증 실패(원격 400·로컬 exit 2)
 *  - general(기본 store)·all 검색: includeJira:false 면 jira-mem 을 호출하지 않고 store:"jira" 결과가 없다
 *  - includeJira 기본값이면 기존처럼 jira-mem 을 호출해 병합한다(회귀 가드)
 *  - images 검색은 includeJira 와 무관하게 jira-mem 을 호출하지 않는다
 *
 * 전략: node:http 로 Qdrant(points/search)·임베딩(/v1/embeddings)·jira-mem-api(/tools/memory_search)를
 * 흉내 내고 env 를 import 전에 고정한다 — 실서비스·실데이터에 닿지 않는다.
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { fetch as undiciFetch } from "undici";

const COLLECTION = "search_include_jira";
const GENERAL_ID = "11111111-1111-4111-8111-111111111111";
const JIRA_ID = "22222222-2222-4222-8222-222222222222";

let server: Server;
let jiraCalls = 0;
let embeddingUnavailable = false;
let unexpected: string[] = [];
let memorySearch: typeof import("../src/tools/memorySearch.js").memorySearch;
let memorySearchSchema: typeof import("../src/tools/memorySearch.js").memorySearchSchema;
const nativeFetch = globalThis.fetch;

/**
 * 요청 본문을 끝까지 읽는다(응답 전에 소비해야 연결이 정상 종료된다).
 *
 * @param req - 들어온 요청
 */
async function drain(req: IncomingMessage): Promise<void> {
  for await (const _chunk of req) {
    /* 본문 내용은 쓰지 않는다 */
  }
}

/**
 * JSON 응답을 보낸다.
 *
 * @param res - 응답 객체
 * @param body - JSON 으로 직렬화할 본문
 * @param status - HTTP 상태 코드
 */
function respond(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * memorySearch 핸들러 응답(JSON 텍스트)을 객체로 푼다.
 *
 * @param resp - 핸들러 ToolResponse
 */
function payloadOf(resp: { content: Array<{ text: string }>; isError?: boolean }): {
  results: Array<{ id: string; store: string }>;
} {
  assert.notEqual(resp.isError, true, resp.content[0]?.text);
  return JSON.parse(resp.content[0].text) as { results: Array<{ id: string; store: string }> };
}

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    await drain(req);
    if (req.method === "POST" && url.pathname === `/collections/${COLLECTION}/points/search`) {
      respond(res, {
        result: [{
          id: GENERAL_ID,
          version: 1,
          score: 0.8,
          payload: {
            title: "general-hit",
            content: "운영 메모리",
            store: "general",
            status: "published",
            category: "note",
            priority: "medium",
            tags: [],
            createdAt: "2026-09-01T00:00:00.000Z",
          },
        }],
        status: "ok",
        time: 0,
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/embeddings") {
      if (embeddingUnavailable) {
        respond(res, { error: "embedding unavailable" }, 400);
        return;
      }
      respond(res, { data: [{ index: 0, embedding: [1, 0, 0, 0] }] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/tools/memory_search") {
      jiraCalls += 1;
      respond(res, {
        results: [{ id: JIRA_ID, score: 0.95, title: "ITSM-1 jira-hit", content: "지라", category: "reference", tags: ["jira"] }],
      });
      return;
    }
    unexpected.push(`${req.method} ${url.pathname}`);
    respond(res, { status: "error" }, 500);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  process.env.QDRANT_URL = base;
  process.env.COLLECTION_NAME = COLLECTION;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.EMBEDDING_PROVIDER = "openai";
  process.env.EMBEDDING_BASE_URL = `${base}/v1`;
  process.env.EMBEDDING_MODEL = "search-include-jira-test";
  process.env.EMBEDDING_DIMENSIONS = "4";
  process.env.EMBEDDING_TIMEOUT_MS = "2000";
  process.env.TYPESENSE_ENABLED = "false";
  process.env.CACHE_ENABLED = "false";
  process.env.ZIME_ASYNC_SYNC = "false";
  process.env.JIRA_MEM_ENABLED = "true";
  process.env.JIRA_MEM_URL = base;
  process.env.JIRA_MEM_API_KEY = "test-jira-key";

  ({ memorySearch, memorySearchSchema } = await import("../src/tools/memorySearch.js"));
  const { config } = await import("../src/config.js");
  assert.equal(config.jiraMem.enabled, true);
});

beforeEach(() => {
  jiraCalls = 0;
  embeddingUnavailable = false;
  unexpected = [];
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  globalThis.fetch = nativeFetch;
});

test("스키마: includeJira 를 생략하면 true(기존 federated 동작 유지)", () => {
  const parsed = memorySearchSchema.parse({ query: "x" }) as Record<string, unknown>;
  assert.equal(parsed.includeJira, true);
});

test("의미 검색만 가능한 구성에서 임베딩 오류를 빈 검색 결과로 돌려주지 않는다", async () => {
  embeddingUnavailable = true;
  await assert.rejects(memorySearch(memorySearchSchema.parse({ query: "test outage", includeJira: false })), /400/);
});

test("스키마: includeJira:false 를 그대로 보존한다", () => {
  const parsed = memorySearchSchema.parse({ query: "x", includeJira: false }) as Record<string, unknown>;
  assert.equal(parsed.includeJira, false);
});

test("스키마: includeJira 는 boolean 만 받는다 (문자열·숫자 거부)", () => {
  for (const bad of ["false", "true", 0, 1, null]) {
    assert.equal(memorySearchSchema.safeParse({ query: "x", includeJira: bad }).success, false, String(bad));
  }
});

test("general 검색 기본값: jira-mem 을 호출해 store:jira 결과를 병합한다 (회귀 가드)", async () => {
  const payload = payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x" })));
  assert.equal(jiraCalls, 1);
  assert.deepEqual(payload.results.map((r) => r.store).sort(), ["general", "jira"]);
  assert.deepEqual(unexpected, []);
});

test("general 검색 includeJira:false: jira-mem 을 호출하지 않고 jira 결과가 없다", async () => {
  const payload = payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x", includeJira: false })));
  assert.equal(jiraCalls, 0);
  assert.deepEqual(payload.results.map((r) => r.id), [GENERAL_ID]);
  assert.deepEqual(unexpected, []);
});

test("all 검색 기본값: jira-mem 을 병합한다 (회귀 가드)", async () => {
  const payload = payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x", store: "all" })));
  assert.equal(jiraCalls, 1);
  assert.ok(payload.results.some((r) => r.store === "jira"));
});

test("all 검색 includeJira:false: jira-mem 을 호출하지 않고 jira 결과가 없다", async () => {
  const payload = payloadOf(
    await memorySearch(memorySearchSchema.parse({ query: "x", store: "all", includeJira: false })),
  );
  assert.equal(jiraCalls, 0);
  assert.equal(payload.results.some((r) => r.store === "jira"), false);
  assert.deepEqual(payload.results.map((r) => r.id), [GENERAL_ID]);
});

/**
 * D3 — jira-mem 요청은 query·limit 만 보내므로 jira 결과는 운영 필터(tags·category·priority·날짜·draft status)를
 * 지키지 못한다. 그런 필터가 있으면 jira 병합을 건너뛰어 필터를 어기는 결과가 섞이지 않게 한다.
 */
const JIRA_UNSUPPORTED_FILTERS: Array<{ name: string; args: Record<string, unknown> }> = [
  { name: "tags", args: { tags: ["zz-nonexistent-tag-xyz"] } },
  { name: "category", args: { category: "decision" } },
  { name: "priority", args: { priority: "critical" } },
  { name: "fromDate", args: { fromDate: "2030-01-01T00:00:00.000Z" } },
  { name: "toDate", args: { toDate: "2000-01-01T00:00:00.000Z" } },
  { name: "status draft", args: { status: "draft" } },
];

for (const store of ["general", "all"] as const) {
  for (const f of JIRA_UNSUPPORTED_FILTERS) {
    test(`D3 ${store} 검색 + ${f.name} 필터: jira-mem 을 호출하지 않고 jira 결과가 섞이지 않는다`, async () => {
      const payload = payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x", store, ...f.args })));
      assert.equal(jiraCalls, 0, "jira-mem 은 이 필터를 적용하지 못한다");
      assert.equal(payload.results.some((r) => r.store === "jira"), false);
    });
  }
}

test("D3 jira-mem 이 지키는 조건(기본 published·includeDrafts·빈 태그 목록)만 있으면 기존처럼 병합한다", async () => {
  for (const args of [{ status: "published" }, { includeDrafts: true }, { tags: [] }]) {
    jiraCalls = 0;
    const payload = payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x", ...args })));
    assert.equal(jiraCalls, 1, JSON.stringify(args));
    assert.ok(payload.results.some((r) => r.store === "jira"), JSON.stringify(args));
  }
});

test("images 검색은 includeJira 와 무관하게 jira-mem 을 호출하지 않는다", async () => {
  for (const includeJira of [true, false]) {
    payloadOf(await memorySearch(memorySearchSchema.parse({ query: "x", store: "images", includeJira })));
  }
  assert.equal(jiraCalls, 0);
});
