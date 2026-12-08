/**
 * CLI jiraGuard 적용 범위(RF4) — `--no-include-jira` 가 jira 결과가 없는 저장소의 compact 출력·입력 검증을 바꾸지 않는다
 *
 * 검증 범위:
 *  - 서버가 jira-mem 을 섞는 저장소는 general(기본·store 생략)과 all 뿐이다(memorySearch.ts general 경로, storeRouter.ts searchAll).
 *    images·files·secrets 검색은 includeJira:false 여도 요청에서 compact 를 빼지 않고, 서버 compact 응답을 그대로 출력한다.
 *    특히 Hermes MAIN forced command 는 모든 search 에 `--no-include-jira` 를 붙이므로 `search --store secrets --compact`
 *    의 제목이 secrets 이름(서버 compact 의 title=name) 그대로여야 한다 — "(제목 없음)" 으로 바뀌면 회귀다.
 *  - general·all 은 방어를 유지한다(전체 형태로 받아 jira 제거 후 서버 compact 와 같은 규칙으로 줄인다).
 *  - CLI 가 요청에서 빼는 compact 는 정확히 true 일 때뿐이다. boolean 이 아닌 compact 는 방어 여부와 무관하게 그대로 보내
 *    서버 검증(HTTP 400 → exit 2)을 받는다 — 방어가 잘못된 값을 지워 exit 0 으로 끝나면 회귀다.
 *
 * 전략: node:http 모의 API(127.0.0.1)는 운영 구버전 API(0.2.10)처럼 동작한다 — 실제 memorySearchSchema 에서
 * includeJira 를 뺀 스키마로 검증하고(zod strip·400), store 별 서버 formatter 와 같은 모양으로 응답하며, jira 는
 * general·all 에만 섞는다. 실제 CLI(main.ts)를 tsx 로 spawn 하고 백엔드 env 는 도달 불가 값으로 고정한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { ZodTypeAny } from "zod";

const GENERAL_ID = "11111111-1111-4111-8111-111111111111";
const JIRA_ID = "22222222-2222-4222-8222-222222222222";
const IMAGE_ID = "44444444-4444-4444-8444-444444444444";
const SECRET_IDS = ["55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
const SECRET_NAMES = ["forgejo-token", "vault-admin"];

/** 모의 서버가 받은 memory_search 요청 본문 */
const received: Array<Record<string, unknown>> = [];
let server: http.Server;
let apiUrl = "";
let oldApiSchema: ZodTypeAny;
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-cli-jira-guard-gate-"));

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

type Row = { id: string; store: string; score: number | null; payload: Record<string, unknown> };

const GENERAL: Row = { id: GENERAL_ID, store: "general", score: 0.8, payload: { title: "general-hit", content: "운영", store: "general" } };
const JIRA: Row = { id: JIRA_ID, store: "jira", score: 0.95, payload: { title: "ITSM-1 jira-hit", content: "지라", store: "jira" } };
const IMAGE: Row = { id: IMAGE_ID, store: "images", score: 0.7, payload: { originalName: "photo.png", store: "images" } };
const SECRETS = SECRET_IDS.map((id, i) => ({ id, name: SECRET_NAMES[i], secretType: "api_key", service: "svc", tags: [], notes: "" }));

/**
 * memorySearch.ts general/images/files 경로의 formatted 항목을 만든다(서버가 제목을 정한다: title → originalName → "(제목 없음)").
 *
 * @param r - 모의 Qdrant 결과
 */
function formatted(r: Row) {
  return {
    id: r.id,
    score: Math.round((r.score ?? 0) * 1000) / 1000,
    store: r.store,
    matchType: "vector",
    title: (r.payload.title as string) || (r.payload.originalName as string) || "(제목 없음)",
    content: typeof r.payload.content === "string" ? r.payload.content : "",
    tags: [],
    pinned: false,
  };
}

/**
 * 운영 구버전 API 의 memory_search 페이로드 — includeJira 를 모르므로 general·all 에는 항상 jira 를 섞는다.
 * 모양은 memorySearch.ts 의 store 별 전체·compact formatter 와 같다.
 *
 * @param a - 스키마 검증(strip)을 통과한 인자
 */
function oldApiSearchPayload(a: Record<string, unknown>): Record<string, unknown> {
  const compact = a.compact === true;
  if (a.store === "all") {
    const rows: Array<{ id: string; score: number | null; store: string; matchType: string; payload: Record<string, unknown> }> = [
      { id: JIRA.id, score: JIRA.score, store: "jira", matchType: "vector", payload: JIRA.payload },
      { id: GENERAL.id, score: GENERAL.score, store: "general", matchType: "vector", payload: GENERAL.payload },
      ...SECRETS.map((s) => ({ id: s.id, score: null, store: "secrets", matchType: "keyword", payload: { name: s.name, secretType: s.secretType } })),
    ];
    if (compact) {
      return {
        resultCount: rows.length,
        results: rows.map((r) => ({ id: r.id, title: (r.payload.title as string) || "(제목 없음)", score: r.score })),
      };
    }
    return { query: a.query, store: "all", resultCount: rows.length, results: rows };
  }
  if (a.store === "secrets") {
    if (compact) return { resultCount: SECRETS.length, results: SECRETS.map((s) => ({ id: s.id, title: s.name, score: null })) };
    return { query: a.query, store: "secrets", resultCount: SECRETS.length, results: SECRETS };
  }
  const rows = a.store === "images" ? [IMAGE] : a.store === "files" ? [] : [JIRA, GENERAL];
  const out = rows.map(formatted);
  if (compact) return { resultCount: out.length, results: out.map((r) => ({ id: r.id, title: r.title, score: r.score })) };
  return { query: a.query, store: a.store, resultCount: out.length, results: out };
}

before(async () => {
  const { memorySearchSchema } = await import("../src/tools/memorySearch.js");
  /* 구버전 스키마는 includeJira 를 모른다 — omit 뒤 zod 기본 strip 으로 키를 버린다 */
  oldApiSchema = memorySearchSchema.omit({ includeJira: true });
  server = http.createServer((req, res) => {
    const tool = decodeURIComponent((req.url ?? "").replace(/^\/tools\//, ""));
    let raw = "";
    req.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (tool !== "memory_search") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      received.push(body);
      const parsed = oldApiSchema.safeParse(body);
      if (!parsed.success) {
        /* routes/tools.ts 의 스키마 검증 실패 응답과 같은 모양 */
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "bad_request", reason: "schema_validation", message: parsed.error.message }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        content: [{ type: "text", text: JSON.stringify(oldApiSearchPayload(parsed.data as Record<string, unknown>), null, 2) }],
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
 * 실제 CLI(main.ts)를 원격 모드로 한 번 실행하고, 그 실행이 보낸 memory_search 요청 본문을 함께 돌려준다.
 *
 * @param args - CLI 인자
 * @param stdinText - `--input -` 로 보낼 stdin 내용
 */
function runSearch(args: string[], stdinText = ""): Promise<{ code: number | null; stdout: string; stderr: string; body?: Record<string, unknown> }> {
  const start = received.length;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...ISOLATED_BACKEND_ENV,
        ZIME_REMOTE: "true",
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
      const bodies = received.slice(start);
      assert.ok(bodies.length <= 1, "memory_search 요청이 두 번 이상 나갔습니다");
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), body: bodies[0] });
    });
  });
}

/**
 * 같은 인자로 서버가 직접 만든 compact 응답에서 jira 항목만 뺀 것 — 방어가 켜진 경로의 기대값(서버와 같은 제목 규칙).
 *
 * @param store - 검색 저장소(생략하면 general)
 */
function serverCompactWithoutJira(store?: string) {
  const payload = oldApiSearchPayload({ query: "x", store: store ?? "general", compact: true }) as {
    results: Array<{ id: string; title: unknown; score: unknown }>;
  };
  const results = payload.results.filter((r) => r.id !== JIRA_ID);
  return { resultCount: results.length, results };
}

test("MAIN forced command 와 같은 argv: secrets compact 제목이 secrets 이름 그대로다 (서버 compact 유지)", async () => {
  /* forced command build_argv 결과 — 값 옵션은 `--opt=값`, search 끝에 --no-include-jira 고정 */
  const r = await runSearch(["--json", "search", "--store=secrets", "--query=x", "--compact", "--no-include-jira"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.body?.store, "secrets");
  assert.equal(r.body?.includeJira, false);
  assert.equal(r.body?.compact, true, "jira 가 없는 저장소는 compact 를 요청에서 빼지 않는다");
  assert.deepEqual(JSON.parse(r.stdout), {
    resultCount: 2,
    results: SECRET_IDS.map((id, i) => ({ id, title: SECRET_NAMES[i], score: null })),
  });
  assert.equal(r.stdout.includes("(제목 없음)"), false);
});

test("images·files 도 방어를 켜지 않는다 — compact 를 그대로 보내고 서버 compact 를 그대로 출력한다", async () => {
  const images = await runSearch(["--json", "search", "--store", "images", "--query", "x", "--compact", "--no-include-jira"]);
  assert.equal(images.code, 0, images.stderr);
  assert.equal(images.body?.compact, true);
  assert.deepEqual(JSON.parse(images.stdout), { resultCount: 1, results: [{ id: IMAGE_ID, title: "photo.png", score: 0.7 }] });
  const files = await runSearch(["--json", "search", "--store", "files", "--query", "x", "--compact", "--no-include-jira"]);
  assert.equal(files.code, 0, files.stderr);
  assert.equal(files.body?.compact, true);
  assert.deepEqual(JSON.parse(files.stdout), { resultCount: 0, results: [] });
});

test("general(생략·명시)·all 은 방어 유지 — compact 없이 받아 jira 를 빼고 서버 compact 와 같은 결과를 낸다", async () => {
  for (const store of [undefined, "general", "all"]) {
    const args = ["--json", "search", "--query", "x", "--compact", "--no-include-jira"];
    if (store) args.push("--store", store);
    const r = await runSearch(args);
    assert.equal(r.code, 0, `${store}: ${r.stderr}`);
    assert.equal(r.body?.includeJira, false);
    assert.equal("compact" in (r.body ?? {}), false, `${store}: 방어 경로는 compact 를 빼고 전체 형태로 받는다`);
    assert.deepEqual(JSON.parse(r.stdout), serverCompactWithoutJira(store), `${store}: 서버 compact 와 제목·점수가 같아야 한다`);
    assert.equal(r.stdout.includes(JIRA_ID), false);
  }
});

test("boolean 이 아닌 compact 는 방어가 켜진 저장소에서도 서버로 보내 검증(400 → exit 2)을 받는다", async () => {
  for (const bad of ["yes", 1, null]) {
    for (const store of [undefined, "all", "secrets"]) {
      const input = { query: "x", includeJira: false, compact: bad, ...(store ? { store } : {}) };
      const r = await runSearch(["--json", "search", "--input", "-"], JSON.stringify(input));
      assert.equal(r.code, 2, `${JSON.stringify(input)}: ${r.stderr}`);
      assert.deepEqual(r.body?.compact, bad, `${JSON.stringify(input)}: 서버가 검증하도록 compact 를 그대로 보낸다`);
      assert.equal(r.stdout.includes(JIRA_ID), false);
    }
  }
});

test("compact:false 는 서버 기본값과 같다 — 방어는 jira 만 뺀 전체 형태를 낸다", async () => {
  const r = await runSearch(["--json", "search", "--input", "-"], JSON.stringify({ query: "x", includeJira: false, compact: false }));
  assert.equal(r.code, 0, r.stderr);
  assert.notEqual(r.body?.compact, true);
  const out = JSON.parse(r.stdout) as { resultCount: number; results: Array<{ id: string }> };
  assert.deepEqual(out.results.map((x) => x.id), [GENERAL_ID]);
  assert.equal(out.resultCount, 1);
});

test("jiraGuardActive: memory_search·includeJira:false·jira 를 섞는 저장소(생략·general·all)일 때만 켜진다", async () => {
  const { jiraGuardActive } = await import("../src/cli/jiraGuard.js");
  for (const store of [undefined, "general", "all"]) {
    const args: Record<string, unknown> = { query: "x", includeJira: false };
    if (store !== undefined) args.store = store;
    assert.equal(jiraGuardActive("memory_search", args), true, String(store));
  }
  for (const store of ["images", "files", "secrets", "bogus", null, ["general"]]) {
    assert.equal(jiraGuardActive("memory_search", { query: "x", includeJira: false, store }), false, JSON.stringify(store));
  }
  assert.equal(jiraGuardActive("memory_search", { query: "x", includeJira: true }), false);
  assert.equal(jiraGuardActive("memory_search", { query: "x" }), false);
  assert.equal(jiraGuardActive("memory_list", { includeJira: false }), false);
});

test("stripJiraSearchEnvelope: 뺄 jira 가 없고 compact 도 아니면 서버 응답을 다시 만들지 않고 그대로 돌려준다", async () => {
  const { stripJiraSearchEnvelope } = await import("../src/cli/jiraGuard.js");
  const clean = { content: [{ type: "text", text: JSON.stringify({ query: "q", store: "general", resultCount: 1, results: [{ id: "a", store: "general", title: "A", score: 0.5 }] }) }] };
  assert.equal(stripJiraSearchEnvelope(clean, false), clean, "지울 것이 없으면 서버 응답을 다시 만들지 않는다");
});

test("stripJiraSearchEnvelope: compact 제목은 결과 모양별 서버 formatter 규칙을 따른다 (secrets 행은 name)", async () => {
  const { stripJiraSearchEnvelope } = await import("../src/cli/jiraGuard.js");
  const wrap = (payload: unknown) => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
  const unwrap = (env: unknown) => JSON.parse((env as { content: Array<{ text: string }> }).content[0].text);

  const shapes = wrap({
    results: [
      { id: "g", store: "general", title: "General", score: 0.5 },
      { id: "s", name: "secret-name", secretType: "api_key" },
      { id: "p", store: "general", payload: { title: "From payload" }, score: 0.4 },
      { id: "q", store: "secrets", payload: { name: "all-secret" }, score: null },
      { id: "j", store: "jira", title: "J", score: 0.9 },
    ],
  });
  assert.deepEqual(unwrap(stripJiraSearchEnvelope(shapes, true)), {
    resultCount: 4,
    results: [
      { id: "g", title: "General", score: 0.5 },
      /* secrets 전체 형태 행은 서버 secrets compact 처럼 name 을 제목으로 쓴다 */
      { id: "s", title: "secret-name", score: null },
      { id: "p", title: "From payload", score: 0.4 },
      /* all 경로의 서버 compact 는 payload.title 만 본다 — secrets 항목은 서버와 같이 "(제목 없음)" */
      { id: "q", title: "(제목 없음)", score: null },
    ],
  });
});
