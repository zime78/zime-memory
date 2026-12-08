/**
 * 원격 모드 CLI 의 download 기본값(D1)·크기 상한과 update --description 혼합 버전 가드(D7)
 *
 * D1(2026-10-04 전수 테스트 DL03v): `download` 기본(url-only) presigned URL 의 호스트가 컨테이너 내부 이름
 *   (`http://zime-memory-minio:9000`)이라 원격 CLI 에서 열리지 않았다(http 000).
 *   → 원격 CLI 는 urlOnly 를 명시하지 않으면 API 경유 base64(urlOnly:false)로 받는다. MinIO 는 노출하지 않는다.
 *   리뷰 1차: 기본 base64 경로는 먼저 urlOnly:true 로 메타(fileSize)만 받아 상한(기본 20MB, ZIME_DOWNLOAD_MAX_BYTES)을
 *   넘으면 바이트를 받지 않고 exit 2 로 끝낸다. 판단은 CLI 에서 한다 — 메타 조회는 모든 API 버전에 있고, 구 API 는
 *   새 상한 인자를 모르는 키로 버리므로 API 쪽 상한은 혼합 버전에서 보호하지 못한다.
 * D7 혼합 버전(리뷰 1차): 구 API 는 memory_update 의 description 을 zod strip 으로 조용히 버린다.
 *   → description 이 있으면 부작용 없는 스키마 탐침(UUID 아닌 id → 핸들러 미실행 400)으로 API 가 description 을 아는지
 *   확인하고, 모르면 요청 없이 exit 2 로 막는다.
 *
 * 전략: node:http 모의 API 가 받은 요청 본문을 기록하고 신·구 API 스키마 동작을 흉내 낸다. 실제 CLI(main.ts)를 tsx 로 spawn 한다.
 * 백엔드 env 는 도달 불가 값으로 고정한다(dotenv 는 기존 키를 덮어쓰지 않는다).
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { memoryDownloadSchema } from "../src/tools/memoryDownload.js";
import { memoryUpdateSchema } from "../src/tools/memoryUpdate.js";
import { UPDATE_DESCRIPTION_PROBE_ARGS } from "../src/cli/remoteClient.js";

const IMAGE_ID = "22222222-2222-4222-8222-222222222222";
const MISSING_ID = "00000000-0000-4000-8000-0000000c0de1";
const DATA_B64 = Buffer.from("png-bytes").toString("base64");
const MB = 1024 * 1024;

/** 모의 API 가 받은 요청 (도구 이름 + 본문) */
const received: Array<{ tool: string; body: Record<string, unknown> }> = [];
/** 모의 API 가 urlOnly:true 메타 응답에 실을 fileSize (undefined 면 키 없음) */
let metaFileSize: number | undefined = 70;
/** true 면 신 API(memory_update 스키마가 description 을 안다), false 면 구 API(strip) */
let apiKnowsDescription = true;
let server: http.Server;
let apiUrl = "";
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-cli-remote-guards-"));

/** src/config.ts 백엔드 env 를 도달 불가 주소·임시 경로로 고정한다 */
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
 * MCP envelope 응답 본문을 만든다.
 *
 * @param payload - 도구 결과 객체
 * @param isError - 핸들러 오류 응답 여부
 */
function envelope(payload: Record<string, unknown>, isError = false): Record<string, unknown> {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], ...(isError ? { isError: true } : {}) };
}

/**
 * 모의 memory_update — UUID 가 아닌 id 는 API 처럼 HTTP 400 schema_validation(message = zod issues JSON)으로 거부한다.
 * 신 API 는 description 빈 문자열 issue 를 함께 내고, 구 API 는 description 을 strip 해 그 issue 가 없다.
 *
 * @param body - 요청 본문
 */
function mockUpdate(body: Record<string, unknown>): { status: number; json: Record<string, unknown> } {
  if (typeof body.id !== "string" || !/^[0-9a-f-]{36}$/.test(body.id)) {
    const issues: Array<Record<string, unknown>> = [
      { validation: "uuid", code: "invalid_string", message: "유효한 UUID 형식이어야 합니다", path: ["id"] },
    ];
    if (apiKnowsDescription && body.description === "") {
      issues.push({ code: "too_small", minimum: 1, type: "string", inclusive: true, exact: false, message: "설명은 비어있을 수 없습니다", path: ["description"] });
    }
    return { status: 400, json: { error: "bad_request", reason: "schema_validation", message: JSON.stringify(issues, null, 2) } };
  }
  return { status: 200, json: envelope({ success: true, id: body.id }) };
}

/**
 * 모의 memory_download — urlOnly 생략 = true(서버 스키마 기본값). 메타 응답에는 fileSize 를 싣는다.
 *
 * @param body - 요청 본문
 */
function mockDownload(body: Record<string, unknown>): { status: number; json: Record<string, unknown> } {
  if (body.id === MISSING_ID) {
    return { status: 200, json: envelope({ success: false, error: `메모리를 찾을 수 없습니다 (ID: ${MISSING_ID})` }, true) };
  }
  const urlOnly = body.urlOnly !== false;
  const meta = { success: true, id: body.id, store: body.store, ...(metaFileSize !== undefined ? { fileSize: metaFileSize } : {}) };
  return {
    status: 200,
    json: envelope(urlOnly
      ? { ...meta, presignedUrl: "http://zime-memory-minio:9000/b/k?sig=x" }
      : { ...meta, data: DATA_B64, encoding: "base64" }),
  };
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
      const { status, json } = tool === "memory_update" ? mockUpdate(body) : mockDownload(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  metaFileSize = 70;
  apiKnowsDescription = true;
});

after(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * 실제 CLI(main.ts)를 원격 모드로 spawn 하고 종료 코드·stdout·stderr 와 이번 실행이 보낸 요청을 돌려준다.
 *
 * @param args - CLI 인자
 * @param stdinText - `--input -` 로 보낼 stdin 내용
 * @param extraEnv - 추가 env (예: ZIME_DOWNLOAD_MAX_BYTES)
 */
function runCli(
  args: string[],
  stdinText = "",
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string; stderr: string; requests: Array<{ tool: string; body: Record<string, unknown> }> }> {
  const start = received.length;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--no-deprecation", "--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...ISOLATED_BACKEND_ENV,
        ZIME_REMOTE: "true",
        ZIME_API_URL: apiUrl,
        ZIME_API_KEY: "dummy-test-key",
        ZIME_API_TIMEOUT_MS: "15000",
        ZIME_DOWNLOAD_MAX_BYTES: "",
        ...extraEnv,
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

// ─── D1: 원격 download 기본값 + 크기 상한 ───

test("D1 원격 download 기본값: 메타(urlOnly:true) 확인 뒤 urlOnly:false 로 API 경유 base64 를 받는다", async () => {
  const r = await runCli(["--json", "download", "--store", "images", IMAGE_ID]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.requests.map((q) => q.body.urlOnly), [true, false], "메타 조회 → 바이트 조회 순서");
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.equal(out.data, DATA_B64);
  assert.equal(out.presignedUrl, undefined);
});

test("D1 원격 download 기본값: fileSize 가 기본 상한(20MB)을 넘으면 바이트를 받지 않고 exit 2 + 대안 안내", async () => {
  metaFileSize = 20 * MB + 1;
  const r = await runCli(["--json", "download", "--store", "files", IMAGE_ID]);
  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(r.requests.map((q) => q.body.urlOnly), [true], "base64 바이트 요청을 보내면 안 된다");
  assert.match(r.stderr, /ZIME_DOWNLOAD_MAX_BYTES/);
  assert.match(r.stderr, /--url-only/);
  assert.match(r.stderr, new RegExp(String(20 * MB)));
  assert.equal(r.stdout, "");

  metaFileSize = 20 * MB;
  const atLimit = await runCli(["--json", "download", "--store", "files", IMAGE_ID]);
  assert.equal(atLimit.code, 0, "상한과 같은 크기는 받는다");
});

test("D1 원격 download: ZIME_DOWNLOAD_MAX_BYTES 로 상한을 조정하고, 잘못된 값은 요청 없이 exit 2", async () => {
  metaFileSize = 100;
  const lowered = await runCli(["--json", "download", "--store", "images", IMAGE_ID], "", { ZIME_DOWNLOAD_MAX_BYTES: "99" });
  assert.equal(lowered.code, 2, lowered.stderr);
  assert.equal(lowered.requests.length, 1);

  for (const bad of ["0", "-1", "abc", "1.5", "20MB"]) {
    const r = await runCli(["--json", "download", "--store", "images", IMAGE_ID], "", { ZIME_DOWNLOAD_MAX_BYTES: bad });
    assert.equal(r.code, 2, `${bad}: ${r.stderr}`);
    assert.deepEqual(r.requests, [], `${bad}: 설정 오류는 API 호출 전에 끝낸다`);
    assert.match(r.stderr, /ZIME_DOWNLOAD_MAX_BYTES/);
  }
});

test("D1 원격 download: 메타 조회가 오류(not-found)면 그 응답으로 exit 1, 바이트 요청 없음", async () => {
  const r = await runCli(["--json", "download", "--store", "images", MISSING_ID]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.requests.length, 1);
  assert.match(r.stdout, /찾을 수 없습니다/);
});

test("D1 원격 download: 메타에 fileSize 가 없으면(판단 불가) 기존처럼 바이트를 받는다", async () => {
  metaFileSize = undefined;
  const r = await runCli(["--json", "download", "--store", "images", IMAGE_ID]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.requests.map((q) => q.body.urlOnly), [true, false]);
});

test("D1 원격 download: --url-only·JSON urlOnly:true·--no-url-only 를 명시하면 그대로 1회 요청(상한 미적용)", async () => {
  metaFileSize = 100 * MB;
  const flag = await runCli(["--json", "download", "--store", "images", IMAGE_ID, "--url-only"]);
  assert.equal(flag.code, 0, flag.stderr);
  assert.deepEqual(flag.requests.map((q) => q.body.urlOnly), [true]);

  const json = await runCli(["--json", "download", "--input", "-"], JSON.stringify({ id: IMAGE_ID, store: "images", urlOnly: true }));
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(json.requests.map((q) => q.body.urlOnly), [true]);

  const noUrl = await runCli(["--json", "download", "--store", "files", IMAGE_ID, "--no-url-only"]);
  assert.equal(noUrl.code, 0, noUrl.stderr);
  assert.deepEqual(noUrl.requests.map((q) => q.body.urlOnly), [false], "명시한 --no-url-only 는 기존 동작(상한 없음)");
});

test("D1 로컬 모드(핸들러 직접 실행) 기본값은 바뀌지 않는다 — 스키마 urlOnly 기본 true", () => {
  assert.equal(memoryDownloadSchema.parse({ id: IMAGE_ID, store: "images" }).urlOnly, true);
});

test("D1 download --help 는 원격 기본 동작(API 경유 base64·상한)과 --url-only 를 안내한다", async () => {
  const r = await runCli(["download", "--help"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /원격/);
  assert.match(r.stdout, /--url-only/);
  assert.match(r.stdout, /base64/);
  assert.match(r.stdout, /ZIME_DOWNLOAD_MAX_BYTES/);
});

// ─── D7: update --description 혼합 버전 가드 ───

test("D7 탐침 인자는 신 API 스키마에서 description issue 를 내고 핸들러에 닿지 않는다(UUID 아닌 id)", () => {
  const parsed = memoryUpdateSchema.safeParse(UPDATE_DESCRIPTION_PROBE_ARGS);
  assert.equal(parsed.success, false);
  if (parsed.success) return;
  const issues = JSON.parse(parsed.error.message) as Array<{ path: unknown[] }>;
  assert.ok(issues.some((i) => i.path[0] === "id"), "id 가 UUID 가 아니라 실행되지 않는다");
  assert.ok(issues.some((i) => i.path[0] === "description"), "신 API 는 description 을 검증한다");
});

test("D7 구 API 상대 update --description → 실제 update 요청 없이 exit 2 + API 갱신 안내", async () => {
  apiKnowsDescription = false;
  const r = await runCli(["--json", "update", IMAGE_ID, "--store", "images", "--description", "새 설명", "--priority", "low"]);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(r.requests.length, 1, "탐침 1회만");
  assert.notEqual(r.requests[0].body.id, IMAGE_ID, "탐침은 실제 id 를 쓰지 않는다");
  assert.match(r.stderr, /description/);
  assert.match(r.stderr, /API/);
});

test("D7 신 API 상대 update --description → 탐침 뒤 description 을 그대로 보낸다", async () => {
  const r = await runCli(["--json", "update", IMAGE_ID, "--store", "files", "--description", "새 설명"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.requests[1].body, { id: IMAGE_ID, store: "files", description: "새 설명" });
});

test("D7 description 이 없는 update 는 탐침하지 않는다 (요청 1회)", async () => {
  apiKnowsDescription = false;
  const r = await runCli(["--json", "update", IMAGE_ID, "--store", "images", "--priority", "low"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].body.id, IMAGE_ID);
});
