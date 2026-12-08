/**
 * CLI `search --no-include-jira` / JSON `includeJira` — 원격 전송과 구버전 API 방어(CLI 쪽 jira 결과 제거)
 *
 * 검증 범위:
 *  - `--no-include-jira`·`--include-jira`·`--input -` JSON `includeJira` 가 원격 요청 본문에 그대로 실린다.
 *    플래그가 없으면 includeJira 를 보내지 않는다(서버 기본값 true — 다른 호출자 동작 불변).
 *  - includeJira:false 인데 API 가 jira 결과를 돌려줘도(구버전 API 는 모르는 키를 조용히 버린다)
 *    CLI 출력(--json·기본 text·--field·--compact)에 store:"jira" 결과가 없고 종료 코드는 그대로다.
 *    compact 응답은 결과마다 store 가 없어 가려낼 수 없으므로 전체 형태로 받아 CLI 가 줄인다.
 *  - includeJira 가 boolean 이 아니면 API 호출 전에 exit 2 (API 버전과 무관한 입력 계약).
 *
 * 전략: node:http 모의 API(127.0.0.1)는 includeJira 를 무시하는 구버전 API 처럼 항상 jira 결과를 섞어 준다.
 * 실제 CLI(main.ts)를 tsx 로 spawn 하고 백엔드 env 는 도달 불가 값으로 고정한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const GENERAL_ID = "11111111-1111-4111-8111-111111111111";
const JIRA_ID = "22222222-2222-4222-8222-222222222222";

/** 모의 서버가 받은 memory_search 요청 본문 */
const received: Array<Record<string, unknown>> = [];
let server: http.Server;
let apiUrl = "";
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-cli-include-jira-"));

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
 * 구버전 API 의 memory_search 응답 페이로드 — includeJira 를 무시하고 general·jira 결과를 섞는다.
 * compact 요청이면 서버 compact 형태(결과에 store 없음)로 준다.
 *
 * @param body - 요청 본문
 */
function oldApiSearchPayload(body: Record<string, unknown>): Record<string, unknown> {
  if (body.query === "handler-fail") return { success: false, error: "검색 핸들러 실패" };
  if (body.store === "all") {
    const results = [
      { id: GENERAL_ID, score: 0.8, store: "general", matchType: "vector", payload: { title: "general-hit", store: "general" } },
      { id: JIRA_ID, score: 0.95, store: "jira", matchType: "vector", payload: { title: "ITSM-1 jira-hit", store: "jira" } },
    ];
    if (body.compact === true) {
      return { resultCount: 2, results: results.map((r) => ({ id: r.id, title: r.payload.title, score: r.score })) };
    }
    return { query: body.query, store: "all", resultCount: 2, results };
  }
  const results = [
    { id: JIRA_ID, score: 0.95, store: "jira", matchType: "vector", title: "ITSM-1 jira-hit", content: "지라", tags: ["jira"], pinned: false },
    { id: GENERAL_ID, score: 0.8, store: "general", matchType: "vector", title: "general-hit", content: "운영", tags: [], pinned: false },
  ];
  if (body.compact === true) {
    return { resultCount: 2, results: results.map((r) => ({ id: r.id, title: r.title, score: r.score })) };
  }
  return { query: body.query, store: body.store ?? "general", resultCount: 2, results };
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
      if (tool === "memory_search") received.push(body);
      const payload = tool === "memory_search" ? oldApiSearchPayload(body) : { success: true };
      const isError = payload.success === false;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        ...(isError ? { isError: true } : {}),
      }));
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
 * 실제 CLI(main.ts)를 원격 모드로 spawn 하고 종료 코드·stdout·stderr 를 모은다.
 *
 * @param args - CLI 인자
 * @param stdinText - `--input -` 로 보낼 stdin 내용
 */
function runCli(
  args: string[],
  stdinText = "",
  remote = true,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args], {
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
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

/**
 * 한 번 실행하고 그 실행이 보낸 memory_search 요청 본문(없으면 undefined)을 함께 돌려준다.
 *
 * @param args - CLI 인자
 * @param stdinText - stdin 내용
 */
async function runSearch(args: string[], stdinText = "") {
  const before = received.length;
  const result = await runCli(args, stdinText);
  const bodies = received.slice(before);
  assert.ok(bodies.length <= 1, "memory_search 요청이 두 번 이상 나갔습니다");
  return { ...result, body: bodies[0] };
}

test("--no-include-jira: 요청에 includeJira:false 를 싣고, 구버전 API 의 jira 결과를 출력에서 뺀다", async () => {
  const r = await runSearch(["--json", "search", "--query", "x", "--no-include-jira"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body?.includeJira, false);
  const out = JSON.parse(r.stdout) as { resultCount: number; results: Array<{ id: string; store: string }> };
  assert.deepEqual(out.results.map((x) => x.id), [GENERAL_ID]);
  assert.equal(out.resultCount, 1);
  assert.equal(r.stdout.includes(JIRA_ID), false);
});

test("플래그가 없으면 includeJira 를 보내지 않고 출력도 그대로다 (기존 동작)", async () => {
  const r = await runSearch(["--json", "search", "--query", "x"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.body);
  assert.equal("includeJira" in r.body, false);
  assert.ok(r.stdout.includes(JIRA_ID));
});

test("--include-jira: includeJira:true 를 보내고 결과를 거르지 않는다", async () => {
  const r = await runSearch(["--json", "search", "--query", "x", "--include-jira"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body?.includeJira, true);
  assert.ok(r.stdout.includes(JIRA_ID));
});

test("--compact + --no-include-jira: 전체 형태로 요청해 jira 를 거른 뒤 CLI 가 compact 로 줄인다", async () => {
  const r = await runSearch(["--json", "search", "--query", "x", "--compact", "--no-include-jira"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body?.includeJira, false);
  assert.notEqual(r.body?.compact, true, "compact 응답은 store 가 없어 jira 를 가려낼 수 없다");
  assert.deepEqual(JSON.parse(r.stdout), {
    resultCount: 1,
    results: [{ id: GENERAL_ID, title: "general-hit", score: 0.8 }],
  });
});

test("--store all + --no-include-jira(+compact): payload.title 로 줄이고 jira 가 없다", async () => {
  const full = await runSearch(["--json", "search", "--query", "x", "--store", "all", "--no-include-jira"]);
  assert.equal(full.code, 0, full.stderr);
  assert.equal(full.body?.store, "all");
  assert.equal(full.stdout.includes(JIRA_ID), false);
  const compact = await runSearch(["--json", "search", "--query", "x", "--store", "all", "--compact", "--no-include-jira"]);
  assert.equal(compact.code, 0, compact.stderr);
  assert.deepEqual(JSON.parse(compact.stdout), {
    resultCount: 1,
    results: [{ id: GENERAL_ID, title: "general-hit", score: 0.8 }],
  });
});

test("--input - JSON includeJira:false 도 같은 방어를 적용한다", async () => {
  const r = await runSearch(["--json", "search", "--input", "-"], JSON.stringify({ query: "x", includeJira: false }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body?.includeJira, false);
  assert.equal(r.stdout.includes(JIRA_ID), false);
});

test("includeJira 가 boolean 이 아니면 API 호출 전에 exit 2", async () => {
  for (const bad of ["false", 0, null]) {
    const r = await runSearch(["--json", "search", "--input", "-"], JSON.stringify({ query: "x", includeJira: bad }));
    assert.equal(r.code, 2, `${String(bad)}: ${r.stderr}`);
    assert.equal(r.body, undefined, "잘못된 타입인데 API 를 호출했습니다");
    assert.match(r.stderr, /includeJira/);
  }
});

test("로컬 모드도 includeJira 잘못된 타입은 zod 검증으로 exit 2 (백엔드 호출 전)", async () => {
  const r = await runCli(["--json", "search", "--input", "-"], JSON.stringify({ query: "x", includeJira: "false" }), false);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /includeJira/);
});

test("기본 text 출력·--field 에서도 jira 가 제거된다", async () => {
  const text = await runSearch(["search", "--query", "x", "--no-include-jira"]);
  assert.equal(text.code, 0, text.stderr);
  assert.equal(text.stdout.trim().split("\n").length, 1);
  assert.equal(text.stdout.includes(JIRA_ID), false);
  const field = await runSearch(["--field", "resultCount", "search", "--query", "x", "--no-include-jira"]);
  assert.equal(field.code, 0, field.stderr);
  assert.equal(field.stdout.trim(), "1");
});

test("핸들러 에러 envelope 은 그대로 전달하고 종료 코드(1)도 바뀌지 않는다", async () => {
  const r = await runSearch(["--json", "search", "--query", "handler-fail", "--no-include-jira"]);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stdout + r.stderr, /검색 핸들러 실패/);
});

test("stripJiraSearchEnvelope: 단위 규칙 (비대상 통과·에러 통과·store/payload.store 기준 제거·compact 제목)", async () => {
  const { stripJiraSearchEnvelope } = await import("../src/cli/jiraGuard.js");
  const wrap = (payload: unknown, isError = false) => ({
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  });
  const unwrap = (env: unknown) => JSON.parse((env as { content: Array<{ text: string }> }).content[0].text);

  assert.equal(stripJiraSearchEnvelope("plain", false), "plain");
  const errorEnv = wrap({ results: [{ id: JIRA_ID, store: "jira" }] }, true);
  assert.deepEqual(stripJiraSearchEnvelope(errorEnv, false), errorEnv);
  const notJson = { content: [{ type: "text", text: "not-json" }] };
  assert.deepEqual(stripJiraSearchEnvelope(notJson, false), notJson);

  const mixed = wrap({
    query: "q",
    resultCount: 3,
    notice: "n",
    results: [
      { id: "a", store: "general", title: "A", score: 0.5 },
      { id: "b", store: "jira", title: "B", score: 0.9 },
      { id: "c", store: "general", payload: { store: "jira", title: "C" }, score: 0.4 },
    ],
  });
  assert.deepEqual(unwrap(stripJiraSearchEnvelope(mixed, false)), {
    query: "q",
    resultCount: 1,
    notice: "n",
    results: [{ id: "a", store: "general", title: "A", score: 0.5 }],
  });
  const forCompact = wrap({
    results: [
      { id: "a", store: "general", payload: { title: "From payload" }, score: null },
      { id: "d", store: "files", score: 0.3 },
    ],
  });
  assert.deepEqual(unwrap(stripJiraSearchEnvelope(forCompact, true)), {
    resultCount: 2,
    results: [
      { id: "a", title: "From payload", score: null },
      { id: "d", title: "(제목 없음)", score: 0.3 },
    ],
  });
});
