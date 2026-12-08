/**
 * RF1 · RF14 — 새 CLI(원격 모드) + 구버전 API 조합의 CLI 쪽 방어
 *
 * RF1(설계 F1): C1 빈 필터 보호가 API 스키마에만 있어, 원격 모드 CLI 는 `--tags ,`(CSV 분할 후 빈 배열)·
 *   JSON `tags: []` 를 그대로 API 로 보냈다. 구버전 API(0.2.10 이하)는 빈 tags 를 "필터 있음"으로
 *   통과시키고 buildFilter 가 빈 tags 를 건너뛰어 **store 전체를 영구 삭제**한 뒤 exit 0 으로 끝났다.
 *   (공백뿐인 태그는 구버전 API 에서 원문 일치라 대개 0건이다 — store 전체 삭제는 빈 배열일 때뿐.)
 *   → CLI 가 API 호출 전에 스키마와 같은 판정(bulkDeleteFilterRejection)으로 거부해야 한다(exit 2, 요청 0건).
 * RF15(LOW-A 연계): 공백뿐인 태그 값은 다른 필터와 함께 줘도 거부한다 — 스키마가 그 태그 필터를 버리면 태그 조건 없이
 *   category·priority 만으로 지워 list 로 확인한 대상보다 넓어진다. 원격 가드도 같은 판정·문구를 쓴다.
 * RF14(설계 F2): includeJira:false 인데 구버전 API 가 jira 결과를 섞어 주면 jiraGuard 가 조용히 지워
 *   결과가 --limit 보다 적어진다. → 지운 건수를 stderr 경고 1줄로 알린다(stdout·종료 코드 불변).
 *
 * 전략: node:http 모의 서버가 구버전 API 처럼 동작한다 — bulk-delete 는 0.2.10 스키마(빈 배열 통과)와
 *   buildFilter(빈 tags 무시 → store 전체 12건)를 흉내 내고, search 는 includeJira 를 무시하고 jira 2건을 섞는다
 *   (지운 수 2 와 남긴 수 1 이 달라야 경고 건수가 무엇을 세는지 구분된다).
 *   받은 요청은 전부 기록한다. 실제 CLI(main.ts)를 tsx 로 spawn 하고 백엔드 env 는 도달 불가 값으로 고정한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

/** 로컬·원격 거부 메시지에 공통으로 나와야 하는 규칙 문구 (memoryBulkDelete.ts 스키마 refine 문구) */
const EMPTY_FILTER_RULE = "비어 있지 않은 필터 조건이 최소 하나 필요합니다";
/** 공백뿐인 태그 필터 거부 규칙 문구 (memoryBulkDelete.ts tags refine 문구) */
const BLANK_TAG_RULE = "공백뿐인 태그 값은 필터가 아닙니다";
/** 구버전 API 가 빈 태그 필터로 지우는 store 전체 건수 (모의 값) */
const WHOLE_STORE = 12;
const GENERAL_ID = "11111111-1111-4111-8111-111111111111";
const JIRA_ID = "22222222-2222-4222-8222-222222222222";
const JIRA_ID_2 = "33333333-3333-4333-8333-333333333333";

/** 모의 API 가 받은 요청 (도구 이름 + 본문) */
const received: Array<{ tool: string; body: Record<string, unknown> }> = [];
let server: http.Server;
let apiUrl = "";
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-cli-old-api-guards-"));

/** src/config.ts 백엔드 env 를 도달 불가 주소·임시 경로로 고정한다(dotenv 는 기존 키를 덮어쓰지 않는다) */
const ISOLATED_BACKEND_ENV: Record<string, string> = {
  QDRANT_URL: "http://127.0.0.1:1",
  EMBEDDING_BASE_URL: "http://127.0.0.1:1/v1",
  MINIO_ENDPOINT: "127.0.0.1",
  MINIO_PORT: "1",
  TYPESENSE_ENABLED: "false",
  JIRA_MEM_ENABLED: "false",
  JIRA_MEM_URL: "http://127.0.0.1:1",
  JIRA_MEM_API_KEY: "",
  VAULTWARDEN_ENABLED: "false",
  SQLCIPHER_DB_PATH: path.join(tmpRoot, "secrets.db"),
  ZIME_ENCRYPTION_KEY: "",
  ZIME_SAFETY_BACKUP_DIR: path.join(tmpRoot, "safety-backups"),
  ZIME_JOB_QUEUE_DIR: path.join(tmpRoot, "queue"),
  CACHE_ENABLED: "false",
  CACHE_DB_PATH: path.join(tmpRoot, "cache.db"),
};

/**
 * 구버전 API(0.2.10)의 memory_bulk_delete 를 흉내 낸다 — 스키마는 빈 배열·공백 태그를 "필터 있음"으로 통과시키고,
 * buildFilter 는 빈 tags 를 건너뛰어 store 조건만 남긴다(= store 전체).
 *
 * @param body - 요청 본문
 * @returns HTTP 상태와 응답 페이로드
 */
function oldApiBulkDelete(body: Record<string, unknown>): { status: number; payload: Record<string, unknown> } {
  const { category, tags, priority } = body;
  if (tags !== undefined && (!Array.isArray(tags) || !tags.every((t) => typeof t === "string"))) {
    return { status: 400, payload: { error: "bad_request", reason: "schema_validation", message: "tags: Expected array" } };
  }
  if (category === undefined && tags === undefined && priority === undefined) {
    return {
      status: 400,
      payload: { error: "bad_request", reason: "schema_validation", message: "최소 하나의 필터 조건이 필요합니다 (전체 삭제 방지)" },
    };
  }
  const tagList = (tags as string[] | undefined) ?? [];
  const filter: Record<string, unknown> = { store: body.store ?? "general" };
  if (category !== undefined) filter.category = category;
  if (tagList.length > 0) filter.tags = tagList;
  if (priority !== undefined) filter.priority = priority;
  const narrowed = Object.keys(filter).length > 1;
  const count = narrowed ? 3 : WHOLE_STORE;
  if (body.confirm !== "DELETE") {
    return { status: 200, payload: { success: false, preview: true, matchedCount: count, filter } };
  }
  return { status: 200, payload: { success: true, deletedCount: count, filter, message: `${count}건의 메모리가 삭제되었습니다` } };
}

/**
 * 구버전 API 의 memory_search 를 흉내 낸다 — includeJira 를 모르므로 버리고 jira 결과 2건을 섞는다.
 * query "no-jira" 는 jira 가 섞이지 않은 응답이다(경고가 나오면 안 되는 대조군).
 *
 * @param body - 요청 본문
 */
function oldApiSearch(body: Record<string, unknown>): Record<string, unknown> {
  const general = { id: GENERAL_ID, score: 0.8, store: "general", matchType: "vector", title: "general-hit", content: "운영", tags: [] };
  const jira = { id: JIRA_ID, score: 0.95, store: "jira", matchType: "vector", title: "ITSM-1 jira-hit", content: "지라", tags: ["jira"] };
  const jira2 = { id: JIRA_ID_2, score: 0.9, store: "jira", matchType: "vector", title: "ITSM-2 jira-hit", content: "지라2", tags: ["jira"] };
  const results = body.query === "no-jira" ? [general] : [jira, jira2, general];
  return { query: body.query, store: body.store ?? "general", resultCount: results.length, results };
}

before(async () => {
  server = http.createServer((req, res) => {
    const tool = decodeURIComponent((req.url ?? "").replace(/^\/tools\//, ""));
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      received.push({ tool, body });
      if (tool === "memory_bulk_delete") {
        const { status, payload } = oldApiBulkDelete(body);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(status === 200 ? { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] } : payload));
        return;
      }
      const payload = tool === "memory_search" ? oldApiSearch(body) : { success: true };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * 실제 CLI(main.ts)를 spawn 하고 종료 코드·stdout·stderr 와 이번 실행이 보낸 요청을 돌려준다.
 * 자식 node 는 `--no-deprecation` 으로 띄운다 — Node 26 은 테스트 로더(tsx)의 `module.register()` 에 DEP0205 경고를
 * stderr 첫 줄로 내므로, 그대로 두면 CLI 자신의 stderr 머리말(`startsWith`) 단정이 런타임 버전에 따라 깨진다.
 *
 * @param args - CLI 인자
 * @param stdinText - `--input -` 로 보낼 stdin 내용
 * @param remote - false 면 로컬 모드(ZIME_REMOTE=false)
 */
function runCli(
  args: string[],
  stdinText = "",
  remote = true,
): Promise<{ code: number | null; stdout: string; stderr: string; requests: Array<{ tool: string; body: Record<string, unknown> }> }> {
  const start = received.length;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-deprecation", "--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...ISOLATED_BACKEND_ENV,
        ZIME_REMOTE: remote ? "true" : "false",
        ZIME_API_URL: apiUrl,
        ZIME_API_KEY: "dummy-test-key",
        ZIME_API_TIMEOUT_MS: "15000",
      },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        requests: received.slice(start),
      });
    });
  });
}

test("전제: 모의 구버전 API 는 빈 태그 필터를 store 전체 삭제로 처리한다", () => {
  const r = oldApiBulkDelete({ tags: [], confirm: "DELETE" });
  assert.equal(r.status, 200);
  assert.equal(r.payload.deletedCount, WHOLE_STORE);
  assert.deepEqual(r.payload.filter, { store: "general" });
});

test("RF1 원격 bulk-delete 빈 필터(플래그·JSON·공백·preview·images)는 API 호출 없이 exit 2 — 로컬과 같은 규칙 문구", async () => {
  const cases: Array<{ name: string; args: string[]; stdin?: string; rule: string }> = [
    { name: "--tags , --confirm DELETE", args: ["--json", "bulk-delete", "--tags", ",", "--confirm", "DELETE"], rule: EMPTY_FILTER_RULE },
    { name: "--tags '  ' --confirm DELETE", args: ["--json", "bulk-delete", "--tags", "  ", "--confirm", "DELETE"], rule: BLANK_TAG_RULE },
    { name: "--tags , (preview)", args: ["--json", "bulk-delete", "--tags", ","], rule: EMPTY_FILTER_RULE },
    { name: "--confirm DELETE (필터 없음)", args: ["--json", "bulk-delete", "--confirm", "DELETE"], rule: EMPTY_FILTER_RULE },
    {
      name: "JSON tags []",
      args: ["--json", "bulk-delete", "--input", "-"],
      stdin: JSON.stringify({ tags: [], confirm: "DELETE" }),
      rule: EMPTY_FILTER_RULE,
    },
    {
      name: "JSON images + 공백 태그",
      args: ["--json", "bulk-delete", "--input", "-"],
      stdin: JSON.stringify({ store: "images", tags: ["", " "], confirm: "DELETE" }),
      rule: BLANK_TAG_RULE,
    },
  ];
  for (const c of cases) {
    const r = await runCli(c.args, c.stdin ?? "");
    assert.equal(r.code, 2, `${c.name}: exit 2 여야 한다 — stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.deepEqual(r.requests, [], `${c.name}: 빈 필터로 API 를 호출하면 안 된다 (구버전 API 는 store 전체 삭제)`);
    assert.ok(r.stderr.startsWith("[memory_bulk_delete] 입력 검증 실패"), `${c.name}: 로컬 모드와 같은 머리말 — ${r.stderr}`);
    assert.ok(r.stderr.includes(c.rule), `${c.name}: 로컬·신규 API 와 같은 규칙 문구 — ${r.stderr}`);
  }
});

test("RF1·RF15 원격 bulk-delete: 다른 필터와 함께 준 공백뿐인 태그도 API 호출 없이 exit 2 (태그 조건이 빠져 삭제 범위가 넓어지지 않게)", async () => {
  const cases: Array<{ name: string; args: string[]; stdin?: string }> = [
    { name: "--category note --tags ''", args: ["--json", "bulk-delete", "--category", "note", "--tags", "", "--confirm", "DELETE"] },
    { name: "--priority low --tags '  ' (preview)", args: ["--json", "bulk-delete", "--priority", "low", "--tags", "  "] },
    {
      name: "JSON category + 공백 태그",
      args: ["--json", "bulk-delete", "--input", "-"],
      stdin: JSON.stringify({ category: "note", tags: ["", "  "], confirm: "DELETE" }),
    },
  ];
  for (const c of cases) {
    const r = await runCli(c.args, c.stdin ?? "");
    assert.equal(r.code, 2, `${c.name}: exit 2 여야 한다 — stdout: ${r.stdout} stderr: ${r.stderr}`);
    assert.deepEqual(r.requests, [], `${c.name}: 태그 조건이 빠진 필터로 API 를 호출하면 안 된다`);
    assert.ok(r.stderr.startsWith("[memory_bulk_delete] 입력 검증 실패"), `${c.name}: 로컬 모드와 같은 머리말 — ${r.stderr}`);
    assert.ok(r.stderr.includes(BLANK_TAG_RULE), `${c.name}: 로컬·신규 API 와 같은 규칙 문구 — ${r.stderr}`);
  }
});

test("RF1 로컬 모드도 같은 입력을 같은 머리말·규칙 문구·exit 2 로 거부한다 (parity)", async () => {
  for (const [args, stdin, rule] of [
    [["--json", "bulk-delete", "--tags", ",", "--confirm", "DELETE"], "", EMPTY_FILTER_RULE],
    [["--json", "bulk-delete", "--input", "-"], JSON.stringify({ tags: [], confirm: "DELETE" }), EMPTY_FILTER_RULE],
    [["--json", "bulk-delete", "--tags", "  ", "--confirm", "DELETE"], "", BLANK_TAG_RULE],
    [["--json", "bulk-delete", "--category", "note", "--tags", "", "--confirm", "DELETE"], "", BLANK_TAG_RULE],
  ] as const) {
    const r = await runCli([...args], stdin, false);
    assert.equal(r.code, 2, r.stderr);
    assert.deepEqual(r.requests, [], "로컬 모드는 API 를 부르지 않는다");
    assert.ok(r.stderr.startsWith("[memory_bulk_delete] 입력 검증 실패"), r.stderr);
    assert.ok(r.stderr.includes(rule), r.stderr);
  }
});

test("RF1 가드 오탐 없음: 비어 있지 않은 필터는 요청 1건이 원형 그대로 나간다 (본문 정규화 없음)", async () => {
  const flag = await runCli(["--json", "bulk-delete", "--tags", "ops", "--confirm", "DELETE"]);
  assert.equal(flag.code, 0, flag.stderr);
  assert.deepEqual(flag.requests, [{ tool: "memory_bulk_delete", body: { tags: ["ops"], confirm: "DELETE" } }]);

  const withCategory = { category: "note", tags: [], confirm: "DELETE" };
  const json = await runCli(["--json", "bulk-delete", "--input", "-"], JSON.stringify(withCategory));
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(json.requests, [{ tool: "memory_bulk_delete", body: withCategory }], "category 가 유효 필터 — 빈 tags 는 그대로 전달");

  const spaced = { tags: [" ops "] };
  const preview = await runCli(["--json", "bulk-delete", "--input", "-"], JSON.stringify(spaced));
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(preview.requests, [{ tool: "memory_bulk_delete", body: spaced }], "태그 trim 은 서버 몫 — CLI 는 본문을 바꾸지 않는다");

  // 공백 값이 섞여도 비어 있지 않은 태그가 있으면 필터다 — 거부하지 않고 본문도 그대로 보낸다(공백 값 제거는 서버 스키마 몫)
  const mixed = { category: "note", tags: ["", " ops "] };
  const mixedRun = await runCli(["--json", "bulk-delete", "--input", "-"], JSON.stringify(mixed));
  assert.equal(mixedRun.code, 0, mixedRun.stderr);
  assert.deepEqual(mixedRun.requests, [{ tool: "memory_bulk_delete", body: mixed }]);
});

test("RF1 가드 규칙 단위: bulkDeleteFilterRejection 은 스키마(refine)와 같은 판정·문구를 낸다", async () => {
  const mod = await import("../src/tools/memoryBulkDelete.js");
  const { isEmptyBulkDeleteFilter, bulkDeleteFilterRejection, memoryBulkDeleteSchema } = mod;
  assert.equal(typeof isEmptyBulkDeleteFilter, "function", "원격 가드와 스키마가 공유하는 판정 함수가 있어야 한다");
  assert.equal(typeof bulkDeleteFilterRejection, "function", "원격 가드가 쓰는 거부 판정(문구 포함)이 스키마 모듈에 있어야 한다");
  const inputs: Array<Record<string, unknown>> = [
    {},
    { tags: [] },
    { tags: ["", "  "] },
    { store: "files", tags: [" "] },
    { tags: ["ops"] },
    { tags: [" ops ", ""] },
    { category: "note", tags: [] },
    { priority: "low" },
    { category: "note", tags: [""] },
    { priority: "low", tags: ["  ", ""] },
    { category: "note", tags: ["", " ops "] },
  ];
  for (const input of inputs) {
    const parsed = memoryBulkDeleteSchema.safeParse(input);
    const rejection = bulkDeleteFilterRejection(input);
    assert.equal(rejection !== null, !parsed.success, `판정 불일치: ${JSON.stringify(input)}`);
    if (rejection !== null && !parsed.success) {
      assert.ok(
        parsed.error.issues.some((issue) => issue.message === rejection),
        `원격 가드 문구가 스키마 문구와 달라지면 안 된다: ${JSON.stringify(input)} → ${rejection}`,
      );
    }
  }
  // 빈 필터 판정 자체는 그대로다 — 공백뿐인 태그 필터만 있으면(normalize 뒤 태그 없음) 빈 필터다
  assert.equal(isEmptyBulkDeleteFilter({ tags: ["", "  "] }), true);
  assert.equal(isEmptyBulkDeleteFilter({ category: "note", tags: [""] }), false);
  // 형식 오류(문자열 배열 아님)는 어느 규칙에도 해당하지 않는다 — 서버 스키마가 형식 오류로 거부한다
  for (const tags of ["ops", [1], null, ["", 1]]) {
    assert.equal(isEmptyBulkDeleteFilter({ tags }), false, JSON.stringify(tags));
    assert.equal(bulkDeleteFilterRejection({ category: "note", tags }), null, JSON.stringify(tags));
  }
});

test("RF14 includeJira:false 인데 구버전 API 가 jira 를 섞으면 지운 건수를 stderr 경고 1줄로 알린다 (stdout·exit 불변)", async () => {
  const r = await runCli(["--json", "search", "--query", "x", "--no-include-jira"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { resultCount: number; results: Array<{ id: string }> };
  assert.deepEqual(out.results.map((x) => x.id), [GENERAL_ID]);
  const warnings = r.stderr.split("\n").filter((line) => line.includes("jira 결과"));
  assert.equal(warnings.length, 1, `경고 1줄이어야 한다 — stderr: ${r.stderr}`);
  // 모의 응답은 jira 2건 + general 1건 — 경고는 남긴 수(1)가 아니라 지운 수(2)를 알려야 한다
  assert.match(warnings[0], /^\[memory_search\] 경고: .* 2건을 /);
});

test("RF14 대조군: jira 가 없거나 includeJira 를 끄지 않았으면 경고하지 않는다", async () => {
  const clean = await runCli(["--json", "search", "--query", "no-jira", "--no-include-jira"]);
  assert.equal(clean.code, 0, clean.stderr);
  assert.equal(clean.stderr.includes("경고"), false, `지운 것이 없으면 경고 없음 — ${clean.stderr}`);
  const unguarded = await runCli(["--json", "search", "--query", "x"]);
  assert.equal(unguarded.code, 0, unguarded.stderr);
  assert.ok(unguarded.stdout.includes(JIRA_ID), "includeJira 미지정이면 jira 결과를 그대로 둔다");
  assert.equal(unguarded.stderr.includes("경고"), false, `가드가 꺼져 있으면 경고 없음 — ${unguarded.stderr}`);
});
