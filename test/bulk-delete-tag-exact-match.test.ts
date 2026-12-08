/**
 * RF15/F3 — bulk-delete 의 태그 필터는 공백뿐인 값만 버리고, 남는 태그는 원문 그대로 매칭해야 한다.
 *
 * 결함: C1 수정이 비어 있지 않은 태그까지 trim 해(`' foo '` → `'foo'`) 삭제 대상을 바꿨다. 저장(memory_save)·list·search 는
 * 태그를 trim 하지 않으므로, `bulk-delete --tags ' foo '` 가 list 로 확인한 공백 포함 항목 대신 plain `foo` 항목을
 * 영구 삭제했다(G6 실측: 이전 빌드 matched 2 filter [' foo '], 후보 matched 1 filter ['foo']).
 *
 * 검증 (필터를 실제로 평가하는 가짜 Qdrant — count·scroll·delete 가 must/must_not/match.any/range 를 적용):
 *   - preview 의 matchedCount·filter 와 list 결과가 같은 대상을 가리킨다
 *   - confirm DELETE 는 공백 포함 항목만 지우고 plain `foo` 항목은 남긴다
 *   - 공백뿐인 값은 버리고(C1 유지) 남는 태그는 원문 그대로 스키마·deleteByFilter 를 통과한다
 *   - 값이 모두 공백인 태그 필터는 category·priority 와 함께여도 거부한다 — 버리면 태그 조건 없이 category 전체를
 *     지운다(critic 실측: 이전 빌드 1건 → 후보 3건). 빈 배열(`[]`)은 이전 빌드처럼 "태그 필터 없음"이다
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fetch as undiciFetch } from "undici";

const COLLECTION = "bulk_delete_tag_exact";

type Point = { id: string; payload: Record<string, unknown> };
type Condition = {
  key?: string;
  match?: { value?: unknown; any?: unknown[] };
  range?: { gt?: string; gte?: string; lt?: string; lte?: string };
  is_empty?: { key: string };
};
type Filter = { must?: Condition[]; must_not?: Condition[] } | undefined;

/** 공백 포함 태그 2건(W1·W2), plain 태그 1건(P), 무관 1건(Q), soft-delete 된 공백 태그 1건(D) */
const IDS = {
  W1: "44444444-0000-4000-8000-000000000001",
  W2: "44444444-0000-4000-8000-000000000002",
  P: "44444444-0000-4000-8000-000000000003",
  Q: "44444444-0000-4000-8000-000000000004",
  D: "44444444-0000-4000-8000-000000000005",
} as const;

let server: Server;
let points: Point[];
/** 가짜 Qdrant 가 받은 count·delete 필터 기록 */
let seenFilters: Array<{ op: string; filter: Filter }>;
let bulkDeleteMod: typeof import("../src/tools/memoryBulkDelete.js");
let listMod: typeof import("../src/tools/memoryList.js");
let qdrant: typeof import("../src/services/qdrantService.js");
const nativeFetch = globalThis.fetch;
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-bulk-tag-exact-"));

/**
 * 테스트용 공개(published) general 메모리 포인트를 만든다.
 *
 * @param id - 포인트 UUID
 * @param tags - 저장된 태그 (원문 그대로)
 * @param extra - 추가 payload (예: deletedAt)
 */
function point(id: string, tags: string[], extra: Record<string, unknown> = {}): Point {
  return {
    id,
    payload: { title: id.slice(-1), content: "본문", tags, category: "note", priority: "medium", status: "published", store: "general", ...extra },
  };
}

/** 초기 데이터셋 — G6 재현 구성 */
function initialPoints(): Point[] {
  return [
    point(IDS.W1, [" foo "]),
    point(IDS.W2, [" foo ", "bar"]),
    point(IDS.P, ["foo"]),
    point(IDS.Q, ["other"]),
    point(IDS.D, [" foo "], { deletedAt: "2026-09-29T00:00:00.000Z" }),
  ];
}

/**
 * Qdrant 조건 하나를 payload 에 평가한다 (배열 필드는 원소 중 하나라도 맞으면 참 — Qdrant 의미).
 *
 * @param payload - 포인트 payload
 * @param cond - must/must_not 조건
 */
function matchCondition(payload: Record<string, unknown>, cond: Condition): boolean {
  if (cond.is_empty) {
    const v = payload[cond.is_empty.key];
    return v === undefined || v === null || (Array.isArray(v) && v.length === 0);
  }
  const raw = payload[cond.key ?? ""];
  const values: unknown[] = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  if (cond.match && "any" in cond.match) return values.some((v) => (cond.match?.any ?? []).includes(v));
  if (cond.match && "value" in cond.match) return values.some((v) => v === cond.match?.value);
  if (cond.range) {
    const r = cond.range;
    return values.some((v) => typeof v === "string" &&
      (r.gt === undefined || v > r.gt) && (r.gte === undefined || v >= r.gte) &&
      (r.lt === undefined || v < r.lt) && (r.lte === undefined || v <= r.lte));
  }
  throw new Error(`지원하지 않는 조건: ${JSON.stringify(cond)}`);
}

/** 필터 전체(must AND, must_not NOT)를 평가한다 */
function matchFilter(payload: Record<string, unknown>, filter: Filter): boolean {
  if (!filter) return true;
  return (filter.must ?? []).every((c) => matchCondition(payload, c)) &&
    !(filter.must_not ?? []).some((c) => matchCondition(payload, c));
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

/** 남아 있는 포인트 id 집합 (정렬) */
function remainingIds(): string[] {
  return points.map((p) => p.id).sort();
}

/**
 * ToolResponse 의 JSON 본문을 파싱한다.
 *
 * @param res - 도구 핸들러 응답
 */
function parseBody(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** 필터 기록에서 tags 조건의 match.any 값을 꺼낸다 */
function tagValues(filter: Filter): unknown[] | undefined {
  return (filter?.must ?? []).find((c) => c.key === "tags")?.match?.any;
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
    const base = `/collections/${COLLECTION}`;
    const filter = body.filter as Filter;
    if (req.method === "POST" && url.pathname === `${base}/points/count`) {
      seenFilters.push({ op: "count", filter });
      ok({ count: points.filter((p) => matchFilter(p.payload, filter)).length });
    } else if (req.method === "POST" && url.pathname === `${base}/points/scroll`) {
      seenFilters.push({ op: "scroll", filter });
      ok({ points: points.filter((p) => matchFilter(p.payload, filter)).map((p) => structuredClone(p)), next_page_offset: null });
    } else if (req.method === "POST" && url.pathname === `${base}/points/delete`) {
      assert.ok(filter, "bulk-delete 는 필터 셀렉터로 지워야 한다");
      seenFilters.push({ op: "delete", filter });
      points = points.filter((p) => !matchFilter(p.payload, filter));
      ok({ operation_id: 1, status: "completed" });
    } else if (req.method === "POST" && url.pathname === `${base}/snapshots`) {
      ok({ name: "pre-bulk-delete.snapshot", size: 1 });
    } else {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: { error: `unexpected ${req.method} ${url.pathname}` }, time: 0 }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  process.env.HOME = path.join(tmpRoot, "home");
  process.env.QDRANT_URL = `http://127.0.0.1:${address.port}`;
  process.env.COLLECTION_NAME = COLLECTION;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.ZIME_ASYNC_SYNC = "false";
  process.env.ZIME_JOB_QUEUE_DIR = path.join(tmpRoot, "queue");
  process.env.TYPESENSE_ENABLED = "false";
  process.env.JIRA_MEM_ENABLED = "false";
  delete process.env.ZIME_REMOTE;

  bulkDeleteMod = await import("../src/tools/memoryBulkDelete.js");
  listMod = await import("../src/tools/memoryList.js");
  qdrant = await import("../src/services/qdrantService.js");
});

beforeEach(() => {
  points = initialPoints();
  seenFilters = [];
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  globalThis.fetch = nativeFetch;
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("preview: 공백 포함 태그는 원문 그대로 매칭해 list 와 같은 대상을 가리킨다", async () => {
  const listed = await listMod.memoryList(listMod.memoryListSchema.parse({ tags: [" foo "] }));
  const listedIds = (parseBody(listed).memories as Array<{ id: string }>).map((m) => m.id).sort();
  assert.deepEqual(listedIds, [IDS.W1, IDS.W2], "list 는 저장된 공백 포함 태그와 정확히 일치하는 항목을 보여 준다");

  const preview = await bulkDeleteMod.memoryBulkDelete(bulkDeleteMod.memoryBulkDeleteSchema.parse({ tags: [" foo "] }));
  const body = parseBody(preview);
  assert.equal(body.preview, true);
  assert.equal(body.matchedCount, 2, "preview 대상 수가 list 와 같아야 한다");
  assert.deepEqual((body.filter as { tags?: string[] }).tags, [" foo "], "preview 가 보여 주는 필터도 원문이어야 한다");
  assert.deepEqual(remainingIds(), Object.values(IDS).slice().sort(), "preview 는 아무것도 지우지 않는다");
});

test("confirm DELETE: ' foo ' 요청은 공백 포함 항목만 지우고 plain 'foo' 항목은 남긴다 (대상 전환 없음)", async () => {
  const resp = await bulkDeleteMod.memoryBulkDelete(
    bulkDeleteMod.memoryBulkDeleteSchema.parse({ tags: [" foo "], confirm: "DELETE" }),
  );
  assert.equal(resp.isError, undefined);
  assert.equal(parseBody(resp).deletedCount, 2);
  assert.deepEqual(remainingIds(), [IDS.W1, IDS.W2, IDS.P, IDS.Q, IDS.D].filter((id) => id !== IDS.W1 && id !== IDS.W2).sort(),
    "plain 'foo'(P) 는 남고 공백 포함 W1·W2 만 지워져야 한다 — soft-delete 된 D 는 필터 밖");
  const deleteFilter = seenFilters.find((f) => f.op === "delete")?.filter;
  assert.deepEqual(tagValues(deleteFilter), [" foo "]);
});

test("대조군: plain 'foo' 요청은 plain 항목만 지운다", async () => {
  const resp = await bulkDeleteMod.memoryBulkDelete(
    bulkDeleteMod.memoryBulkDeleteSchema.parse({ tags: ["foo"], confirm: "DELETE" }),
  );
  assert.equal(parseBody(resp).deletedCount, 1);
  assert.deepEqual(remainingIds(), [IDS.W1, IDS.W2, IDS.Q, IDS.D].sort());
});

test("정규화: 공백뿐인 값만 버리고(C1 유지) 남는 태그는 원문 그대로 둔다", async () => {
  const schema = bulkDeleteMod.memoryBulkDeleteSchema;
  const parsed = schema.safeParse({ tags: [" foo ", "", "   ", "bar"] });
  assert.equal(parsed.success, true);
  assert.deepEqual(parsed.success && parsed.data.tags, [" foo ", "bar"]);
  assert.equal(schema.safeParse({ tags: ["", "  "], confirm: "DELETE" }).success, false, "공백뿐이면 필터가 아니다");

  await qdrant.deleteByFilter({ store: "general", tags: [" foo ", " "] });
  assert.deepEqual(tagValues(seenFilters.find((f) => f.op === "delete")?.filter), [" foo "],
    "deleteByFilter 심층 방어도 공백뿐인 값만 빼고 원문을 보낸다");
  await assert.rejects(qdrant.deleteByFilter({ store: "general", tags: ["  ", ""] }), /필터/);
});

test("공백뿐인 태그 + 다른 필터는 거부하고(태그 조건이 빠져 범위가 넓어지지 않게), 빈 배열 + 다른 필터는 태그 필터 없음으로 둔다", async () => {
  const schema = bulkDeleteMod.memoryBulkDeleteSchema;
  for (const input of [
    { category: "note", tags: [""] },
    { category: "note", tags: ["  "] },
    { priority: "medium", tags: ["", " "] },
  ]) {
    const parsed = schema.safeParse({ ...input, confirm: "DELETE" });
    assert.equal(parsed.success, false, `태그 조건이 조용히 빠지면 category·priority 전체가 지워진다: ${JSON.stringify(input)}`);
    assert.ok(
      !parsed.success && parsed.error.issues.some((issue) => issue.message === bulkDeleteMod.BLANK_TAG_FILTER_MESSAGE),
      `공백뿐인 태그 거부 문구여야 한다: ${JSON.stringify(input)}`,
    );
  }
  // 혼합 입력은 필터다 — 공백 값만 버리고 나머지는 원문 그대로 매칭한다(이전 빌드는 '' 태그 항목도 매칭해 더 넓었다)
  assert.deepEqual(schema.parse({ category: "note", tags: [" foo ", "", "  "] }).tags, [" foo "]);

  // 빈 배열 + category 는 이전 빌드와 같이 category 만으로 지운다(태그 필터 없음) — soft-delete 된 D 는 필터 밖
  const resp = await bulkDeleteMod.memoryBulkDelete(schema.parse({ category: "note", tags: [], confirm: "DELETE" }));
  assert.equal(resp.isError, undefined);
  assert.equal(parseBody(resp).deletedCount, 4);
  assert.equal(tagValues(seenFilters.find((f) => f.op === "delete")?.filter), undefined, "빈 배열은 태그 조건을 만들지 않는다");
  assert.deepEqual(remainingIds(), [IDS.D]);
});
