/**
 * CLI 원격(thin client) 출력·종료 코드 + 초과 positional 거부 E2E 테스트
 *
 * 검증 범위:
 *  - (A1) 원격 모드도 root 플래그 --field / -q / --json(+--compact) 를 로컬과 같게 적용한다.
 *         기본 출력(플래그 없음)은 unwrap 된 페이로드 1줄 JSON 으로 하위 호환을 유지한다.
 *  - (A1) 종료 코드 parity: envelope isError → 1, 연결 계열 에러 텍스트 → 3,
 *         bulk-delete preview(`success:false, preview:true`, isError 없음) → 0.
 *  - (A1) 에러 응답 + --field / -q (원격·로컬) → stdout 은 그대로 두고 에러 사유를 stderr 에 항상 쓴다.
 *         stdout 이 비어 곧바로 종료해도 200KB 이상 사유가 파이프 stderr 에서 잘리지 않는다.
 *  - (A2) HTTP 비정상 응답 시 stderr 안내문에 퇴역한 직결(SSH) 모드 안내가 없다.
 *         API 도달성 점검 안내는 연결 계열 실패(exit 3)에만 붙고, 400/401/403/413·404·500 등은 서버 본문만 보인다.
 *  - (A3) 선언되지 않은 positional 인자는 원격/로컬 분기 전에 exit 2 로 거부되고,
 *         인자 값은 stderr/stdout 어디에도 표시하지 않는다(개수·글자 수만). 빈 문자열("")은 무시한다.
 *  - (A4) stdout flush — 파이프로 받은 64KiB 초과 출력이 잘리지 않는다.
 *         쓰기 오류는 EPIPE(읽는 쪽 조기 종료)만 허용해 의도한 종료 코드를 유지하고,
 *         ENOSPC 등 그 외 쓰기 오류는 stderr 한국어 안내 + exit 1 (exit 0 으로 끝나지 않는다).
 *  - (A5) 원격 실패 종료 코드 — HTTP 400/401/403/413 → 2, HTTP 500 + reason handler_threw →
 *         서버 message 만 판정해 연결 계열이면 3·아니면 1, HTTP 502/503/504 → 3, 그 외 HTTP → 1,
 *         네트워크 실패·timeout → 3, 설정(transport) 오류 → 2.
 *  - (A6) 배열 옵션은 non-variadic 반복형 — `--tags a,b` / `--tags a --tags b` 허용,
 *         `--tags a b` 의 `b` 는 초과 positional(exit 2).
 *  - (A7) env 불완전 안내 — --no-remote / unset ZIME_REMOTE 를 진단 전용 로컬 백엔드 모드로 안내.
 *  - (A8) commander 파싱 오류(알 수 없는 옵션·옵션 값 누락·잘못된 선택지·알 수 없는 명령·인자 없음) → exit 2,
 *         도움말·버전(root·하위 명령·중첩 하위 명령) → exit 0.
 *         `daemon --interval-hours` 는 1분 이상·타이머 한계 이하의 양의 유한 숫자만 받는다(abc·0·음수·1분 미만·한계 초과 → exit 2).
 *  - (A9) positional id 오염 — 배열 옵션 값 바로 뒤 인자가 [id] 자리로 밀려난 경우(UUID 여도 → exit 2,
 *         `--related-ids=<A> <B>` 포함), UUID 아닌 id → exit 2, JSON 입력 id 와 다른 값 동시 지정 → exit 2 를
 *         원격·로컬 모두 API 호출·핸들러 실행 전에 거부한다. 정상 순서(`update <id> --related-ids A,B`,
 *         `restore --action restore-item <id>`, `download <id> --store files`)는 그대로 통과한다.
 *
 * 전략: node:http 모의 API 서버(127.0.0.1, 임시 포트)를 띄우고 실제 CLI(main.ts)를
 * tsx 로 spawn 한다 — 실서비스(mac mini API/Qdrant)에는 접근하지 않는다.
 * 로컬 모드 경로가 가드 회귀로 핸들러까지 가더라도 실제 백엔드·데이터에 닿지 않도록
 * 모든 spawn 에서 src/config.ts 의 백엔드 env 를 도달 불가 주소·임시 경로로 고정한다.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import { classifyConnectionError } from "../src/cli/exitCodes.js";
import { REMOTE_FAILURE_HINT } from "../src/cli/remoteClient.js";

/** 테스트용 UUID (memory_get positional id) */
const MEMORY_ID = "11111111-1111-4111-8111-111111111111";
/** relatedIds 배열 옵션 검증용 UUID */
const RELATED_ID_A = "22222222-2222-4222-8222-222222222222";
const RELATED_ID_B = "33333333-3333-4333-8333-333333333333";
/** hex 문자(a–f)를 담은 UUID — 대문자형이 원본과 달라 대소문자 무시 비교를 실제로 검증한다 */
const HEX_MEMORY_ID = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";

/** memory_get 이 돌려줄 secrets 페이로드 — value 평문이 --field 출력에 새지 않아야 한다 */
const SECRET_PAYLOAD = {
  success: true,
  id: MEMORY_ID,
  store: "secrets",
  name: "test-api",
  value: "PLAINTEXT-SECRET-VALUE",
  tags: ["infra", "ops"],
};

/** memory_search 성공 페이로드 */
const SEARCH_PAYLOAD = { success: true, count: 1, results: [{ id: MEMORY_ID, score: 0.9 }] };

/** memory_bulk_delete preview 페이로드 (isError 없는 success:false) */
const PREVIEW_PAYLOAD = {
  success: false,
  preview: true,
  matchedCount: 3,
  filter: { store: "general", category: "note" },
  message: '3건의 메모리가 삭제 대상입니다. 실제 삭제하려면 confirm: "DELETE"를 추가하세요.',
};

/**
 * 에러 envelope 의 긴 사유 — 200KB 이상(파이프 버퍼 64KiB 의 수 배). 앞뒤 표식으로 stderr 잘림을 판정한다.
 * --field 가 에러 페이로드에 없는 경로면 stdout 이 비어 곧바로 종료하므로 stderr drain 대기가 필요하다.
 */
const LONG_ERROR_REASON = `LONG-ERROR-HEAD-${"e".repeat(250 * 1024)}-LONG-ERROR-TAIL`;

/** memory_list 대용량 페이로드 — compact 기준 200KB 이상(파이프 버퍼 64KiB 의 수 배) */
const BIG_PAYLOAD = {
  success: true,
  count: 2500,
  memories: Array.from({ length: 2500 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    content: `row-${i}-${"x".repeat(100)}`,
  })),
};

/** 모의 서버가 받은 요청 기록 — 도구 이름 + 요청 JSON 본문 */
const received: Array<{ tool: string; body: Record<string, unknown> }> = [];
let server: http.Server;
let apiUrl = "";

/** spawn 한 CLI 들이 공유하는 임시 루트 (SQLCipher·큐·안전백업 경로 격리) */
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-cli-remote-output-"));

/**
 * src/config.ts 가 읽는 백엔드 env 를 도달 불가 주소·임시 경로로 고정한 값.
 * dotenv 는 이미 존재하는 키를 덮어쓰지 않으므로 저장소 안에서 실행해도 실제 .env 값이 쓰이지 않는다.
 */
const ISOLATED_BACKEND_ENV: Record<string, string> = {
  QDRANT_URL: "http://127.0.0.1:1",
  QDRANT_API_KEY: "",
  EMBEDDING_BASE_URL: "http://127.0.0.1:1/v1",
  EMBEDDING_API_KEY: "",
  MINIO_ENDPOINT: "127.0.0.1",
  MINIO_PORT: "1",
  MINIO_USE_SSL: "false",
  MINIO_ACCESS_KEY: "",
  MINIO_SECRET_KEY: "",
  TYPESENSE_ENABLED: "false",
  TYPESENSE_URL: "http://127.0.0.1:1",
  TYPESENSE_API_KEY: "",
  JIRA_MEM_ENABLED: "false",
  JIRA_MEM_URL: "http://127.0.0.1:1",
  JIRA_MEM_API_KEY: "",
  VAULTWARDEN_ENABLED: "false",
  VAULTWARDEN_URL: "http://127.0.0.1:1",
  SQLCIPHER_DB_PATH: path.join(tmpRoot, "secrets.db"),
  ZIME_ENCRYPTION_KEY: "",
  SSH_BACKUP_HOST: "",
  ZIME_SSH_HOST: "",
  NAS_BACKUP_PATH: "",
  ZIME_SAFETY_BACKUP_DIR: path.join(tmpRoot, "safety-backups"),
  ZIME_JOB_QUEUE_DIR: path.join(tmpRoot, "queue"),
  ZIME_ASYNC_SYNC: "false",
  CACHE_ENABLED: "false",
  CACHE_DB_PATH: path.join(tmpRoot, "cache.db"),
};

/**
 * 자식 CLI 의 stdout 쓰기를 ENOSPC 로 실패시키는 preload 모듈(data: URL, NODE_OPTIONS --import 로 주입).
 * 실제 Writable 오류 경로(write 콜백 err → 'error' 이벤트)를 그대로 타도록 `_write` 만 바꾼다 —
 * macOS 에는 /dev/full 이 없어 디스크 가득 참을 이 방식으로 재현한다.
 */
const STDOUT_ENOSPC_PRELOAD = `data:text/javascript,${encodeURIComponent(
  "process.stdout._write = (_chunk, _encoding, callback) => callback(" +
    "Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }));",
)}`;

/**
 * 서버 ToolResponse envelope 를 만든다 (src/api/routes/tools.ts 의 HTTP 200 응답 형태).
 *
 * @param payload - content[0].text 에 JSON 문자열로 들어갈 페이로드
 * @param isError - 핸들러 에러 envelope 여부
 */
function envelope(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * 도구 이름·인자에 따라 모의 응답(상태 코드 + 본문)을 결정한다.
 * `null` 은 응답하지 않음(timeout 재현)을 뜻한다.
 *
 * @param tool - URL 의 도구 이름
 * @param body - 요청 JSON 본문
 */
function routeMock(
  tool: string,
  body: Record<string, unknown>,
): { status: number; json: unknown } | null {
  if (tool === "memory_get") return { status: 200, json: envelope(SECRET_PAYLOAD) };
  if (tool === "memory_list") return { status: 200, json: envelope(BIG_PAYLOAD) };
  if (tool === "memory_bulk_delete") return { status: 200, json: envelope(PREVIEW_PAYLOAD) };
  if (tool === "memory_count") return { status: 500, json: { error: "internal_error", message: "boom" } };
  if (tool === "memory_search") {
    const query = String(body.query ?? "");
    if (query === "handler-fail") {
      return { status: 200, json: envelope({ success: false, error: "검색 핸들러 실패" }, true) };
    }
    if (query === "long-error") {
      return { status: 200, json: envelope({ success: false, error: LONG_ERROR_REASON }, true) };
    }
    if (query === "conn-fail") {
      return {
        status: 200,
        json: envelope({ success: false, error: "Qdrant 요청 실패: connect ECONNREFUSED 127.0.0.1:6333" }, true),
      };
    }
    if (query === "not-found-uuid") {
      // UUID·ID 안의 숫자열(9000/6333)이 포트로 오인되어 exit 3 이 되면 안 된다
      return {
        status: 200,
        json: envelope(
          { success: false, error: "메모리를 찾을 수 없습니다 (ID: 12349000-6333-4abc-9000-000000009000)" },
          true,
        ),
      };
    }
    if (query === "threw-conn") {
      // API 는 살아 있고 백엔드(Qdrant)가 죽은 경우 — src/api/routes/tools.ts mapHandlerError 의 500 형태
      return {
        status: 500,
        json: {
          error: "internal_error",
          reason: "handler_threw",
          message: "Qdrant 요청 실패: connect ECONNREFUSED 127.0.0.1:6333",
        },
      };
    }
    if (query === "threw-plain") {
      // message 는 일반 핸들러 예외(UUID 안 9000/6333 포함) — 다른 필드의 연결 키워드로 판정하면 안 된다
      return {
        status: 500,
        json: {
          error: "internal_error",
          reason: "handler_threw",
          message: "메모리를 찾을 수 없습니다 (ID: 12349000-6333-4abc-9000-000000009000)",
          hint: "qdrant fetch failed 127.0.0.1:6333",
        },
      };
    }
    if (query === "hang") return null;
    const httpMatch = /^http-(\d{3})$/.exec(query);
    if (httpMatch) {
      // 본문에 연결 계열 키워드(Qdrant)를 넣어도 종료 코드는 HTTP 상태로만 결정돼야 한다
      return { status: Number(httpMatch[1]), json: { error: "mock_error", message: "Qdrant 연결 실패 (mock)" } };
    }
    return { status: 200, json: envelope(SEARCH_PAYLOAD) };
  }
  return { status: 200, json: envelope({ success: true, id: MEMORY_ID }) };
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
      const routed = routeMock(tool, body);
      if (routed === null) return; // 응답 보류 — 클라이언트 timeout 재현
      res.writeHead(routed.status, { "content-type": "application/json" });
      res.end(JSON.stringify(routed.json));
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
 * 실제 CLI 엔트리(main.ts)를 spawn 하고 종료 코드·stdout·stderr 를 수집한다.
 * stdout/stderr 는 파이프로 받는다(Buffer 로 모아 마지막에 UTF-8 디코딩 — 청크 경계의 멀티바이트 보존).
 * 원격 env 는 기본으로 모의 서버에 고정하고, 백엔드 env 는 도달 불가 값으로 고정한다.
 *
 * @param args - CLI 인자 (root 플래그 + 서브커맨드)
 * @param remote - ZIME_REMOTE 값 (false 면 로컬 모드 경로)
 * @param extraEnv - 케이스별 env 덮어쓰기 (예: ZIME_API_URL, ZIME_API_TIMEOUT_MS)
 * @param closeStdout - true 면 spawn 직후 읽는 쪽 stdout 을 닫아 자식의 쓰기가 실제 EPIPE 를 받게 한다
 * @param stdinText - 자식 stdin 으로 보낼 내용 (`--input -` 재현용, 생략 시 빈 stdin 을 곧바로 닫는다)
 */
function runCli(
  args: string[],
  remote = true,
  extraEnv: Record<string, string> = {},
  closeStdout = false,
  stdinText = "",
): Promise<{ code: number | null; stdout: string; stderr: string; stdoutBytes: number }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args],
      {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...ISOLATED_BACKEND_ENV,
          ZIME_REMOTE: remote ? "true" : "false",
          ZIME_API_URL: apiUrl,
          ZIME_API_KEY: "dummy-test-key",
          ZIME_API_TIMEOUT_MS: "15000",
          ...extraEnv,
        },
      },
    );
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // 자식이 stdin 을 읽지 않고 먼저 끝나도(입력 거부 등) 쓰기 쪽 EPIPE 가 테스트 프로세스를 죽이지 않게 한다
    child.stdin.on("error", () => {});
    child.stdin.end(stdinText);
    // 자식이 쓰기 전에(tsx 기동 전) 읽는 쪽을 닫는다 — `| head` 처럼 소비자가 먼저 떠난 상황
    if (closeStdout) child.stdout.destroy();
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => {
      const stdoutBuf = Buffer.concat(out);
      resolve({
        code,
        stdout: stdoutBuf.toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutBytes: stdoutBuf.length,
      });
    });
  });
}

/**
 * 확실히 비어 있는 로컬 포트를 얻는다 (잠깐 listen 했다가 닫는다).
 *
 * @returns 닫힌 127.0.0.1 포트 번호
 */
async function getClosedPort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

// ═══════════════════════════════════════════════════════════════════════════
// (A1) 원격 출력 모드 — 로컬과 동일한 formatResponse 적용
// ═══════════════════════════════════════════════════════════════════════════

test("원격 기본 출력(플래그 없음)은 unwrap 된 페이로드 1줄 JSON 그대로 (하위 호환)", async () => {
  const r = await runCli(["get", MEMORY_ID, "--store", "secrets"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify(SECRET_PAYLOAD)}\n`);
});

test("원격 --field tags 는 해당 경로만 출력하고 secret value 평문을 내보내지 않는다", async () => {
  const r = await runCli(["--json", "--field", "tags", "get", MEMORY_ID, "--store", "secrets"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '["infra","ops"]\n');
  assert.doesNotMatch(r.stdout, /PLAINTEXT-SECRET-VALUE/);
  // 성공 응답은 stderr 에 사유 줄을 쓰지 않는다
  assert.doesNotMatch(r.stderr, /\[memory_get\]/);
});

test("원격 -q 는 quiet 핵심 필드(id)만 출력", async () => {
  const r = await runCli(["-q", "get", MEMORY_ID, "--store", "secrets"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${MEMORY_ID}\n`);
});

test("원격 --json 은 로컬과 같은 pretty JSON, --compact 는 1줄 JSON", async () => {
  const pretty = await runCli(["--json", "search", "--query", "ok"]);
  assert.equal(pretty.code, 0, pretty.stderr);
  assert.equal(pretty.stdout, `${JSON.stringify(SEARCH_PAYLOAD, null, 2)}\n`);

  const compact = await runCli(["--json", "--compact", "search", "--query", "ok"]);
  assert.equal(compact.code, 0, compact.stderr);
  assert.equal(compact.stdout, `${JSON.stringify(SEARCH_PAYLOAD)}\n`);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A1) 원격 종료 코드 — 로컬 writeResponseAndExit 와 동일 규약
// ═══════════════════════════════════════════════════════════════════════════

test("원격 envelope isError → exit 1 (기본 출력은 에러 페이로드 1줄 JSON)", async () => {
  const r = await runCli(["search", "--query", "handler-fail"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, `${JSON.stringify({ success: false, error: "검색 핸들러 실패" })}\n`);
});

test("원격 envelope isError + 연결 계열 에러 텍스트 → exit 3", async () => {
  const r = await runCli(["search", "--query", "conn-fail"]);
  assert.equal(r.code, 3);
});

test("원격 envelope isError + UUID 안의 9000/6333 숫자열 → 연결 실패로 오분류하지 않고 exit 1", async () => {
  const r = await runCli(["search", "--query", "not-found-uuid"]);
  assert.equal(r.code, 1, r.stderr);
});

test("원격 bulk-delete preview(success:false, isError 없음) → exit 0", async () => {
  const r = await runCli(["bulk-delete", "--category", "note"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${JSON.stringify(PREVIEW_PAYLOAD)}\n`);
});

test("원격 에러 envelope + --field(없는 경로) → stdout 은 비고 stderr 에 에러 사유, exit 1", async () => {
  const r = await runCli(["--field", "results.0.id", "search", "--query", "handler-fail"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /\[memory_search\] 검색 핸들러 실패/);
});

test("원격 에러 envelope + --field(없는 경로) + 200KB 이상 사유 → stdout 이 비어 곧바로 종료해도 파이프 stderr 사유가 잘리지 않는다 (exit 1)", async () => {
  const expected = `[memory_search] ${LONG_ERROR_REASON}\n`;
  assert.ok(Buffer.byteLength(expected) > 200 * 1024, "테스트 에러 사유는 200KB 를 넘어야 한다");
  const r = await runCli(["--field", "results.0.id", "search", "--query", "long-error"]);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, "");
  // 실패 메시지에 250KB 를 싣지 않도록 불리언 판정 + 받은 길이만 남긴다
  assert.ok(
    r.stderr.includes(expected),
    `stderr 사유가 끝(LONG-ERROR-TAIL)까지 기록돼야 한다 (받은 stderr ${Buffer.byteLength(r.stderr)}B, 기대 ${Buffer.byteLength(expected)}B 이상)`,
  );
});

test("원격 에러 envelope + -q → stdout 은 기존 quiet 값 그대로, stderr 에 연결 실패 사유, exit 3", async () => {
  const r = await runCli(["-q", "search", "--query", "conn-fail"]);
  assert.equal(r.code, 3);
  assert.equal(r.stdout, "false\n");
  assert.match(r.stderr, /\[memory_search\] Qdrant 요청 실패: connect ECONNREFUSED/);
});

test("로컬(--no-remote) 에러 응답 + --field / -q → stderr 에 에러 사유, exit 1 (stdout 은 기존과 같음)", async () => {
  // memory_link 는 source === target 이면 백엔드 접근 전에 errorResponse 를 돌려준다
  const linkArgs = ["link", "--source-id", MEMORY_ID, "--target-id", MEMORY_ID];
  const field = await runCli(["--no-remote", "--field", "sourceId", ...linkArgs], false);
  assert.equal(field.code, 1, field.stderr);
  assert.equal(field.stdout, "");
  assert.match(field.stderr, /\[memory_link\] 자기 자신과는 연결할 수 없습니다/);

  const quiet = await runCli(["--no-remote", "-q", ...linkArgs], false);
  assert.equal(quiet.code, 1, quiet.stderr);
  assert.equal(quiet.stdout, "false\n");
  assert.match(quiet.stderr, /\[memory_link\] 자기 자신과는 연결할 수 없습니다/);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A2) HTTP 비정상 응답 안내문 — 퇴역한 직결(SSH) 모드 안내 제거
// ═══════════════════════════════════════════════════════════════════════════

test("원격 HTTP 500(handler_threw 아님) → exit 1, stderr 에 서버 본문만 — API 도달성 점검 안내·직결 SSH 안내 없음", async () => {
  const r = await runCli(["count"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /HTTP 500/);
  // API 는 응답했으므로 서버 본문(message)을 보여 주고, 도달성 점검 안내로 오진을 부르지 않는다
  assert.match(r.stderr, /"message":"boom"/);
  assert.ok(!r.stderr.includes(REMOTE_FAILURE_HINT), "HTTP 500(연결 계열 아님)에는 도달성 점검 안내를 붙이지 않는다");
  assert.doesNotMatch(r.stderr, /direct SSH|unset ZIME_REMOTE/);
});

test("원격 HTTP 503 → exit 3, stderr 에 서버 본문 + API 도달성 점검 안내(직결 SSH 안내 없음)", async () => {
  const r = await runCli(["search", "--query", "http-503"]);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /Qdrant 연결 실패 \(mock\)/);
  assert.ok(r.stderr.includes(REMOTE_FAILURE_HINT), "연결 계열 실패(503)에는 도달성 점검 안내를 붙인다");
  assert.match(r.stderr, /zime-memory --remote --json stats/);
  assert.doesNotMatch(r.stderr, /direct SSH|unset ZIME_REMOTE/);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A3) 초과 positional 거부 — 원격/로컬 분기 전에 exit 2, 값은 표시하지 않음
// ═══════════════════════════════════════════════════════════════════════════

test("원격: save \"본문\" --title x → exit 2 + 안내(개수·길이만), API 요청 미발사", async () => {
  received.length = 0;
  const r = await runCli(["save", "본문 텍스트", "--title", "x"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /\[memory_save\] positional 인자는 UUID id 만 지원합니다/);
  assert.match(r.stderr, /--content/);
  assert.match(r.stderr, /초과 인자 1개, 길이: 6자/);
  assert.doesNotMatch(r.stderr, /본문 텍스트/, "초과 인자 값은 표시하지 않는다");
  assert.equal(r.stdout, "");
  assert.equal(received.length, 0, "초과 positional 거부는 API 호출 전에 일어나야 한다");
});

test("원격: get <id> extra → id 외 초과 인자만 거부 (exit 2)", async () => {
  received.length = 0;
  const r = await runCli(["get", MEMORY_ID, "extra", "--store", "secrets"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /초과 인자 1개, 길이: 5자/);
  assert.doesNotMatch(r.stderr, /extra/);
  assert.equal(received.length, 0);
});

test("로컬(--no-remote): save \"본문\" → 백엔드 접근 없이 exit 2", async () => {
  const r = await runCli(["--no-remote", "save", "본문 텍스트", "--title", "x"], false);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /positional 인자는 UUID id 만 지원합니다/);
  assert.doesNotMatch(r.stderr, /본문 텍스트/);
});

test("초과 인자로 넘어간 짧은·긴 비밀값은 stdout/stderr 어디에도 나타나지 않는다 (개수·글자 수만)", async () => {
  received.length = 0;
  const shortSecret = "SHORT-SECRET-7f3a"; // 17자
  const longSecret = `LONG-SECRET-${"Z".repeat(60)}`; // 72자
  const r = await runCli(["save", shortSecret, longSecret, "--store", "secrets"]);
  assert.equal(r.code, 2);
  for (const out of [r.stdout, r.stderr]) {
    assert.ok(!out.includes("SHORT-SECRET"), "짧은 비밀값(또는 그 일부)이 출력되면 안 된다");
    assert.ok(!out.includes("LONG-SECRET"), "긴 비밀값(또는 그 앞부분)이 출력되면 안 된다");
    assert.ok(!out.includes("ZZZZ"), "긴 비밀값의 일부가 출력되면 안 된다");
  }
  assert.match(r.stderr, /초과 인자 2개, 길이: 17자, 72자/);
  assert.equal(received.length, 0);
});

test("빈 문자열 초과 인자(\"\")는 없는 것으로 취급한다 (exit 0, API 호출)", async () => {
  received.length = 0;
  const search = await runCli(["search", "--query", "ok", ""]);
  assert.equal(search.code, 0, search.stderr);
  assert.equal(search.stdout, `${JSON.stringify(SEARCH_PAYLOAD)}\n`);

  const get = await runCli(["get", MEMORY_ID, "", "--store", "secrets"]);
  assert.equal(get.code, 0, get.stderr);
  assert.deepEqual(
    received.map((c) => c.tool),
    ["memory_search", "memory_get"],
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// (A4) stdout flush — 파이프 출력이 64KiB 에서 잘리지 않는다
// ═══════════════════════════════════════════════════════════════════════════

test("원격 기본 출력: 200KB 이상 페이로드도 파이프 stdout 에 끝까지 쓴 뒤 종료한다", async () => {
  const expected = `${JSON.stringify(BIG_PAYLOAD)}\n`;
  assert.ok(Buffer.byteLength(expected) > 200 * 1024, "테스트 페이로드는 200KB 를 넘어야 한다");
  const r = await runCli(["list"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdoutBytes, Buffer.byteLength(expected));
  assert.deepEqual(JSON.parse(r.stdout), BIG_PAYLOAD);
});

test("원격 --json: 200KB 이상 pretty JSON 도 잘리지 않는다", async () => {
  const expected = `${JSON.stringify(BIG_PAYLOAD, null, 2)}\n`;
  const r = await runCli(["--json", "list"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdoutBytes, Buffer.byteLength(expected));
  assert.deepEqual(JSON.parse(r.stdout), BIG_PAYLOAD);
});

test("stdout 쓰기 실패(ENOSPC) → 성공 응답이어도 exit 0 이 아닌 exit 1 + stderr 한국어 안내", async () => {
  const r = await runCli(["get", MEMORY_ID, "--store", "secrets"], true, {
    NODE_OPTIONS: `--import=${STDOUT_ENOSPC_PRELOAD}`,
  });
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /\[memory_get\] stdout 쓰기 실패\(ENOSPC\) — 출력이 끝까지 기록되지 않았을 수 있습니다/);
});

test("읽는 쪽이 먼저 닫힌 stdout(실제 EPIPE)은 허용 — 의도한 종료 코드(0 / 1)를 그대로 유지", async () => {
  const ok = await runCli(["get", MEMORY_ID, "--store", "secrets"], true, {}, true);
  assert.equal(ok.code, 0, ok.stderr);
  assert.doesNotMatch(ok.stderr, /EPIPE|stdout 쓰기 실패/);

  const handlerError = await runCli(["search", "--query", "handler-fail"], true, {}, true);
  assert.equal(handlerError.code, 1, handlerError.stderr);
  assert.doesNotMatch(handlerError.stderr, /EPIPE|stdout 쓰기 실패/);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A5) 원격 실패 종료 코드 — HTTP 상태·실패 종류로 결정
// ═══════════════════════════════════════════════════════════════════════════

test("원격 HTTP 400/401/403/413 → 2, 502/503/504 → 3, 404/409/429/500/501 → 1 (본문 message 키워드와 무관)", async () => {
  // 모의 본문 message 는 "Qdrant 연결 실패 (mock)" 이지만 reason 이 handler_threw 가 아니므로 상태로만 정한다
  const cases: Array<[number, number]> = [
    [400, 2],
    [401, 2],
    [403, 2],
    [413, 2],
    [404, 1],
    [409, 1],
    [429, 1],
    [500, 1],
    [501, 1],
    [502, 3],
    [503, 3],
    [504, 3],
  ];
  const results = await Promise.all(
    cases.map(([status]) => runCli(["search", "--query", `http-${status}`])),
  );
  cases.forEach(([status, expected], i) => {
    const r = results[i];
    assert.equal(r.code, expected, `HTTP ${status} → exit ${expected} 이어야 한다 (stderr: ${r.stderr})`);
    assert.match(r.stderr, new RegExp(`HTTP ${status}`));
    // 서버 본문은 상태와 무관하게 보여 주고, 도달성 점검 안내는 연결 계열(exit 3)에만 붙인다
    assert.match(r.stderr, /Qdrant 연결 실패 \(mock\)/, `HTTP ${status}: 서버 본문을 보여 줘야 한다`);
    assert.equal(
      r.stderr.includes(REMOTE_FAILURE_HINT),
      expected === 3,
      `HTTP ${status}: 도달성 점검 안내는 exit 3 일 때만 (stderr: ${r.stderr})`,
    );
  });
});

test("원격 HTTP 500 + reason handler_threw(백엔드 다운) → 서버 message 가 연결 계열이면 exit 3 + 도달성 점검 안내", async () => {
  const r = await runCli(["search", "--query", "threw-conn"]);
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /HTTP 500/);
  assert.match(r.stderr, /handler_threw/);
  assert.ok(r.stderr.includes(REMOTE_FAILURE_HINT));
});

test("원격 HTTP 500 + handler_threw 는 message 만 판정 — UUID 숫자열·다른 필드의 연결 키워드로 3 이 되지 않는다 (exit 1, 안내 없음)", async () => {
  const r = await runCli(["search", "--query", "threw-plain"]);
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /HTTP 500/);
  assert.ok(!r.stderr.includes(REMOTE_FAILURE_HINT));
});

test("원격 timeout(AbortError) → exit 3 + 도달성 점검 안내", async () => {
  const r = await runCli(["search", "--query", "hang"], true, { ZIME_API_TIMEOUT_MS: "300" });
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /timeout/);
  assert.ok(r.stderr.includes(REMOTE_FAILURE_HINT));
});

test("원격 네트워크 실패(닫힌 포트, connection refused) → exit 3 + 도달성 점검 안내", async () => {
  const port = await getClosedPort();
  const r = await runCli(["search", "--query", "ok"], true, { ZIME_API_URL: `http://127.0.0.1:${port}` });
  assert.equal(r.code, 3, r.stderr);
  assert.match(r.stderr, /API 네트워크 실패/);
  assert.ok(r.stderr.includes(REMOTE_FAILURE_HINT));
});

test("원격 transport 설정 오류(비 loopback http://…:9000) → 연결 실패가 아닌 설정 오류 exit 2", async () => {
  received.length = 0;
  const r = await runCli(["search", "--query", "ok"], true, { ZIME_API_URL: "http://example.invalid:9000" });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /보안 정책 위반/);
  assert.ok(!r.stderr.includes(REMOTE_FAILURE_HINT));
  assert.equal(received.length, 0);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A6) 배열 옵션 문법 — non-variadic 반복형 + CSV
// ═══════════════════════════════════════════════════════════════════════════

test("배열 옵션: --tags a,b 와 --tags a --tags b 는 같은 배열로 전달된다", async () => {
  received.length = 0;
  const csv = await runCli(["save", "--content", "본문", "--tags", "a,b"]);
  assert.equal(csv.code, 0, csv.stderr);
  const repeated = await runCli(["save", "--content", "본문", "--tags", "a", "--tags", "b"]);
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.equal(received.length, 2);
  for (const call of received) {
    assert.equal(call.tool, "memory_save");
    assert.deepEqual(call.body.tags, ["a", "b"]);
    assert.equal(call.body.content, "본문");
  }
});

test("배열 옵션: --related-ids 도 CSV·반복을 모두 받는다", async () => {
  received.length = 0;
  const r = await runCli([
    "update",
    MEMORY_ID,
    "--related-ids",
    RELATED_ID_A,
    "--related-ids",
    RELATED_ID_B,
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(received[0]?.body.relatedIds, [RELATED_ID_A, RELATED_ID_B]);
  assert.equal(received[0]?.body.id, MEMORY_ID);
});

test("배열 옵션: --tags a b → b 는 초과 positional (exit 2, API 미호출, 배열 문법 안내)", async () => {
  received.length = 0;
  const r = await runCli(["save", "--content", "본문", "--tags", "a", "b"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /--tags a,b/);
  assert.equal(received.length, 0);
});

test("배열 옵션: update <id> --tags ops \"새 본문\" → 본문이 태그로 흡수되지 않고 exit 2", async () => {
  received.length = 0;
  const r = await runCli(["update", MEMORY_ID, "--tags", "ops", "새 본문"]);
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.stderr, /새 본문/);
  assert.equal(received.length, 0, "tags 가 [\"ops\",\"새 본문\"] 으로 전송되면 안 된다");
});

test("로컬(--no-remote): --tags a b 도 백엔드 접근 전에 exit 2", async () => {
  const r = await runCli(["--no-remote", "save", "--content", "본문", "--tags", "a", "b"], false);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /positional 인자는 UUID id 만 지원합니다/);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A7) env 불완전 안내 — 로컬 폴백 금지 + 진단 전용 로컬 모드 안내
// ═══════════════════════════════════════════════════════════════════════════

test("원격 env 불완전(ZIME_API_KEY 빈 값) → exit 2, --no-remote/unset 은 진단 전용 로컬 백엔드로 안내", async () => {
  received.length = 0;
  const r = await runCli(["search", "--query", "ok"], true, { ZIME_API_KEY: "" });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /ZIME_API_KEY 미설정/);
  assert.match(r.stderr, /--no-remote/);
  assert.match(r.stderr, /unset ZIME_REMOTE/);
  assert.match(r.stderr, /진단 전용/);
  assert.match(r.stderr, /mac mini 데이터와 분리/);
  // 안내문이 연결 계열 키워드를 담으면 재분류 경로에서 exit 3 으로 오분류될 수 있다
  assert.equal(classifyConnectionError(r.stderr), false);
  assert.equal(received.length, 0);
});

// ═══════════════════════════════════════════════════════════════════════════
// (A8) commander 파싱 오류 → exit 2 (입력 오류), 도움말·버전 → exit 0
// ═══════════════════════════════════════════════════════════════════════════

test("commander 파싱 오류(알 수 없는 옵션·옵션 값 누락·잘못된 선택지·알 수 없는 명령·인자 없음) → exit 2, API 미호출", async () => {
  received.length = 0;
  // [인자, commander 가 stderr 에 쓴 메시지] — 하위 명령·중첩 하위 명령(queue status)·daemon 도 같은 규약을 상속해야 한다
  const cases: Array<[string[], RegExp]> = [
    [["search", "--bogus-flag"], /unknown option '--bogus-flag'/],
    [["search", "--query"], /option '--query <value>' argument missing/],
    [["get", MEMORY_ID, "--store", "bogus"], /argument 'bogus' is invalid/],
    [["list", "--limit", "abc"], /argument 'abc' is invalid.*숫자로 변환할 수 없음/],
    [["save", "--resolution", "{bad"], /argument '\{bad' is invalid.*JSON parse 실패/],
    [["--bogus-root", "search", "--query", "ok"], /unknown option '--bogus-root'/],
    [["queue", "status", "--bogus-flag"], /unknown option '--bogus-flag'/],
    [["queue", "list", "--status"], /option '--status <name>' argument missing/],
    [["daemon", "--bogus-flag"], /unknown option '--bogus-flag'/],
    [["bogus-command"], /unknown command 'bogus-command'/],
    [[], /Usage: zime-memory/],
  ];
  const results = await Promise.all(cases.map(([args]) => runCli(args)));
  cases.forEach(([args, stderrRe], i) => {
    const r = results[i];
    const label = args.length > 0 ? args.join(" ") : "(인자 없음)";
    assert.equal(r.code, 2, `${label} → exit 2 이어야 한다 (stderr: ${r.stderr})`);
    assert.match(r.stderr, stderrRe, label);
    assert.equal(r.stdout, "", `${label}: stdout 은 비어야 한다`);
  });
  assert.equal(received.length, 0, "파싱 오류는 API 호출 전에 끝나야 한다");
});

test("--help·--version·하위 명령 --help·중첩 하위 명령 --help·help <cmd> → exit 0 (stdout 출력)", async () => {
  const version = (JSON.parse(readFileSync(path.resolve("package.json"), "utf8")) as { version: string }).version;
  const [rootHelp, rootVersion, saveHelp, queueStatusHelp, helpSearch] = await Promise.all([
    runCli(["--help"]),
    runCli(["--version"]),
    runCli(["save", "--help"]),
    runCli(["queue", "status", "--help"]),
    runCli(["help", "search"]),
  ]);
  assert.equal(rootHelp.code, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /Usage: zime-memory/);
  assert.equal(rootVersion.code, 0, rootVersion.stderr);
  assert.equal(rootVersion.stdout, `${version}\n`);
  assert.equal(saveHelp.code, 0, saveHelp.stderr);
  assert.match(saveHelp.stdout, /Usage: zime-memory save/);
  assert.equal(queueStatusHelp.code, 0, queueStatusHelp.stderr);
  assert.match(queueStatusHelp.stdout, /Usage: zime-memory queue status/);
  assert.equal(helpSearch.code, 0, helpSearch.stderr);
  assert.match(helpSearch.stdout, /Usage: zime-memory search/);
});

test("daemon --interval-hours: abc·0·음수·1분 미만·타이머 한계 초과 → exit 2, 1분 이상 양의 숫자는 통과(--help 로 데몬 미기동 확인)", async () => {
  // parseFloat 시절 `abc` 는 NaN 으로 통과해 자동 백업이 조용히 꺼졌다 — 파서 단계에서 exit 2 로 막아야 한다.
  // 600시간은 setInterval 한계(2^31-1 ms ≈ 596.5시간)를 넘어 Node 가 1ms 로 바꾸는 값이다.
  // 1e-9시간(≈0.0036ms → Node 가 1ms 로 올림)·0.01시간(36초)은 1분 미만이라 백업이 거의 쉬지 않고 반복되는 값이다.
  const invalid = ["abc", "0", "-1", "Infinity", "600", "1e-9", "0.01"];
  // 0.0167시간 ≈ 60.1초 — 최소 1분 경계 바로 위 값도 통과해야 한다
  const validValues = ["1.5", "0.0167"];
  // 파서가 회귀해 데몬이 실제로 기동돼도 lock·heartbeat(~/.zime-memory)가 사용자 홈에 남지 않게 HOME 을 격리한다
  // (회귀 시 데몬은 도달 불가 백엔드 헬스 체크 실패로 약 30초 뒤 스스로 종료한다)
  const daemonEnv = { HOME: path.join(tmpRoot, "daemon-home") };
  const outcomes = await Promise.all([
    // 옵션 파서는 --help 처리 전에 실행되므로 유효 값 + --help 는 파서 통과 후 도움말만 출력하고 끝난다
    ...validValues.map((v) => runCli(["daemon", "--interval-hours", v, "--help"], true, daemonEnv)),
    ...invalid.map((v) => runCli(["daemon", "--interval-hours", v], true, daemonEnv)),
  ]);
  const valid = outcomes.slice(0, validValues.length);
  const results = outcomes.slice(validValues.length);
  invalid.forEach((v, i) => {
    const r = results[i];
    assert.equal(r.code, 2, `--interval-hours ${v} → exit 2 이어야 한다 (stderr: ${r.stderr})`);
    assert.match(r.stderr, new RegExp(`option '--interval-hours <n>' argument '${v}' is invalid`), v);
    assert.equal(r.stdout, "", `--interval-hours ${v}: stdout 은 비어야 한다`);
  });
  assert.match(results[0].stderr, /양의 숫자\(시간\)여야 합니다/);
  assert.match(results[0].stderr, /--no-backup/);
  assert.match(results[4].stderr, /최대 약 596시간/);
  assert.match(results[5].stderr, /최소 1분\(약 0\.0167시간\) 이상이어야 합니다/);
  assert.match(results[6].stderr, /최소 1분\(약 0\.0167시간\) 이상이어야 합니다/);
  validValues.forEach((v, i) => {
    assert.equal(valid[i].code, 0, `--interval-hours ${v} → exit 0 이어야 한다 (stderr: ${valid[i].stderr})`);
    assert.match(valid[i].stdout, /Usage: zime-memory daemon/, v);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// (A9) positional id 오염 — 배열 옵션 뒤 값이 [id] 자리로 밀려나는 경우
// ═══════════════════════════════════════════════════════════════════════════

/** --input - 로 보낼 update JSON — id 를 JSON 쪽에 둔다 */
const UPDATE_JSON_WITH_ID = JSON.stringify({ id: MEMORY_ID, content: "새 본문" });

test("원격: update --input - --tags a <값>(JSON 에 id) → 값이 id 자리로 밀려나도 버리지 않고 exit 2 (API 미호출, 값 미표시, 배열 문법 안내)", async () => {
  received.length = 0;
  const r = await runCli(
    ["update", "--input", "-", "--tags", "a", "STRAY-TAG-VALUE"],
    true,
    {},
    false,
    UPDATE_JSON_WITH_ID,
  );
  assert.equal(r.code, 2, r.stderr);
  // 배열 값 바로 뒤 인자는 UUID 검사보다 먼저 배열 인접 안내로 거부된다
  assert.match(r.stderr, /\[memory_update\] 배열 옵션\(--tags\) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다/);
  assert.match(r.stderr, /--tags a,b/);
  assert.match(r.stderr, /길이: 15자/);
  assert.doesNotMatch(r.stderr, /STRAY-TAG-VALUE/, "id 자리 값은 표시하지 않는다");
  assert.equal(r.stdout, "");
  assert.equal(received.length, 0, "tags [\"a\"] 로 조용히 전송되면 안 된다");
});

test("원격: update --input - --related-ids <A> <B>(JSON 에 id) → UUID 인 B 가 배열 값 바로 뒤 id 자리로 밀려나면 JSON 해석 전에 exit 2 (API 미호출)", async () => {
  received.length = 0;
  const r = await runCli(
    ["update", "--input", "-", "--related-ids", RELATED_ID_A, RELATED_ID_B],
    true,
    {},
    false,
    UPDATE_JSON_WITH_ID,
  );
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\[memory_update\] 배열 옵션\(--related-ids\) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다/);
  assert.match(r.stderr, /--related-ids a,b/);
  assert.ok(!r.stderr.includes(RELATED_ID_A) && !r.stderr.includes(RELATED_ID_B), "배열 값·id 자리 값은 표시하지 않는다");
  assert.equal(received.length, 0);
});

test("원격: update <uuid> --input '{\"id\":…}' → 값이 다르면 exit 2, 같은 UUID(대소문자 무시)면 통과(exit 0)", async () => {
  received.length = 0;
  const different = await runCli(["update", MEMORY_ID, "--input", JSON.stringify({ id: RELATED_ID_A, content: "x" })]);
  assert.equal(different.code, 2, different.stderr);
  assert.match(different.stderr, /id 가 positional 인자와 JSON 입력\(--input\)에 함께 지정됐습니다/);
  const same = await runCli(["update", MEMORY_ID, "--input", JSON.stringify({ id: MEMORY_ID, content: "x" })]);
  assert.equal(same.code, 0, same.stderr);
  // 숫자만 있는 UUID 는 toUpperCase() 결과가 같아 대소문자 무시 비교를 검증하지 못한다 — hex 문자 UUID 를 쓴다
  const upperHexId = HEX_MEMORY_ID.toUpperCase();
  assert.notEqual(upperHexId, HEX_MEMORY_ID, "전제: 대문자형이 원본과 달라야 한다");
  const sameDifferentCase = await runCli([
    "update",
    HEX_MEMORY_ID,
    "--input",
    JSON.stringify({ id: upperHexId, content: "x" }),
  ]);
  assert.equal(sameDifferentCase.code, 0, sameDifferentCase.stderr);
  assert.equal(received.length, 2, "different 는 API 미호출, same 2건만 호출");
  // 두 값이 같은 UUID 로 인정돼 병합 결과(JSON 우선)가 그대로 전송된다
  assert.equal(received[1]?.body.id, upperHexId);
});

test("원격: get <UUID 아님> → 서버 검증을 기다리지 않고 exit 2 (API 미호출, 값 미표시, 배열 옵션 없는 명령은 배열 안내 없음)", async () => {
  received.length = 0;
  const r = await runCli(["get", "NOT-A-UUID-VALUE", "--store", "secrets"]);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\[memory_get\] positional id 는 UUID 여야 합니다/);
  assert.doesNotMatch(r.stderr, /NOT-A-UUID-VALUE/);
  assert.doesNotMatch(r.stderr, /배열 옵션/);
  assert.equal(received.length, 0);
});

test("원격: 배열 옵션 값 바로 뒤 UUID(앞에 id 없음) → [id] 로 바인딩해 다른 메모리를 수정하지 않고 exit 2 (API 미호출, 값 미표시)", async () => {
  received.length = 0;
  // [인자, 안내에 나와야 할 배열 옵션] — 1값 배열 옵션 뒤 UUID 가 [id] 로 바인딩되면 relatedIds=[A] 로 B 를 수정한다
  const cases: Array<[string[], string]> = [
    [["update", "--related-ids", RELATED_ID_A, RELATED_ID_B, "--content", "x"], "--related-ids"],
    [["update", `--related-ids=${RELATED_ID_A}`, RELATED_ID_B, "--content", "x"], "--related-ids"],
    [["update", "--related-ids", RELATED_ID_A, "--related-ids", RELATED_ID_B, MEMORY_ID], "--related-ids"],
    [["update", "--content", "x", "--tags", "ops", RELATED_ID_B], "--tags"],
  ];
  const results = await Promise.all(cases.map(([args]) => runCli(args)));
  cases.forEach(([args, flag], i) => {
    const r = results[i];
    const label = args.join(" ");
    assert.equal(r.code, 2, `${label} → exit 2 이어야 한다 (stderr: ${r.stderr})`);
    assert.match(
      r.stderr,
      new RegExp(`\\[memory_update\\] 배열 옵션\\(${flag}\\) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다`),
      label,
    );
    assert.match(r.stderr, new RegExp(`${flag} a,b`), `${label}: 쉼표 구분 안내`);
    assert.match(r.stderr, /update <id> …/, `${label}: id 위치 안내`);
    assert.match(r.stderr, /id 자리 인자 길이: 36자 — 값은 표시하지 않음/, label);
    for (const value of [RELATED_ID_A, RELATED_ID_B, MEMORY_ID]) {
      assert.ok(!r.stderr.includes(value) && !r.stdout.includes(value), `${label}: 값을 표시하면 안 된다`);
    }
  });
  assert.equal(received.length, 0, "배열 값 뒤 UUID 로 API 를 호출하면 안 된다");
});

test("원격: 정상 순서 — update <id> --related-ids A,B · restore --action restore-item <id> · download <id> --store files → 그대로 전달 (exit 0)", async () => {
  received.length = 0;
  const [update, restore, download] = await Promise.all([
    runCli(["update", MEMORY_ID, "--related-ids", `${RELATED_ID_A},${RELATED_ID_B}`]),
    runCli(["restore", "--action", "restore-item", MEMORY_ID]),
    runCli(["download", MEMORY_ID, "--store", "files"]),
  ]);
  assert.equal(update.code, 0, update.stderr);
  assert.equal(restore.code, 0, restore.stderr);
  assert.equal(download.code, 0, download.stderr);
  // 동시 실행이라 도착 순서가 섞이므로 도구 이름으로 요청을 찾는다
  const bodyOf = (tool: string) => received.find((call) => call.tool === tool)?.body;
  // D1: 원격 download 기본값은 메타(urlOnly:true)로 크기를 확인한 뒤 urlOnly:false(API 경유 base64)로 받는다 — 요청 2회
  assert.equal(received.length, 4);
  assert.deepEqual(bodyOf("memory_update"), { id: MEMORY_ID, relatedIds: [RELATED_ID_A, RELATED_ID_B] });
  assert.deepEqual(bodyOf("memory_restore"), { action: "restore-item", id: MEMORY_ID });
  assert.deepEqual(
    received.filter((call) => call.tool === "memory_download").map((call) => call.body),
    [{ id: MEMORY_ID, store: "files", urlOnly: true }, { id: MEMORY_ID, store: "files", urlOnly: false }],
  );

  // `--` 는 옵션 종료를 명시하므로 배열 값 뒤라도 그 다음 인자는 의도한 positional id 로 받는다
  received.length = 0;
  const dashDash = await runCli(["update", "--related-ids", RELATED_ID_A, "--", MEMORY_ID]);
  assert.equal(dashDash.code, 0, dashDash.stderr);
  assert.deepEqual(received[0]?.body, { id: MEMORY_ID, relatedIds: [RELATED_ID_A] });
});

test("로컬(--no-remote): 배열 옵션 값 바로 뒤 UUID(--related-ids <A> <B>·--related-ids=<A> <B>) → 핸들러 실행 전에 exit 2 (값 미표시)", async () => {
  const cases = [
    ["--no-remote", "update", "--related-ids", RELATED_ID_A, RELATED_ID_B, "--content", "x"],
    ["--no-remote", "update", `--related-ids=${RELATED_ID_A}`, RELATED_ID_B, "--content", "x"],
  ];
  const results = await Promise.all(cases.map((args) => runCli(args, false)));
  results.forEach((r, i) => {
    const label = cases[i].join(" ");
    // 핸들러까지 갔다면 도달 불가 백엔드(ISOLATED_BACKEND_ENV) 때문에 exit 3/1 로 끝난다
    assert.equal(r.code, 2, `${label} → exit 2 이어야 한다 (stderr: ${r.stderr})`);
    assert.match(r.stderr, /\[memory_update\] 배열 옵션\(--related-ids\) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다/, label);
    assert.ok(!r.stderr.includes(RELATED_ID_A) && !r.stderr.includes(RELATED_ID_B), `${label}: 값을 표시하면 안 된다`);
  });
});

test("원격: id 를 positional 또는 JSON 한 곳에만 주면 그대로 전달된다 (exit 0)", async () => {
  received.length = 0;
  const jsonOnly = await runCli(["update", "--input", "-", "--tags", "a,b"], true, {}, false, UPDATE_JSON_WITH_ID);
  assert.equal(jsonOnly.code, 0, jsonOnly.stderr);
  const positionalOnly = await runCli(["update", MEMORY_ID, "--input", JSON.stringify({ content: "x" })]);
  assert.equal(positionalOnly.code, 0, positionalOnly.stderr);
  assert.equal(received.length, 2);
  assert.deepEqual(received[0]?.body, { id: MEMORY_ID, content: "새 본문", tags: ["a", "b"] });
  assert.deepEqual(received[1]?.body, { id: MEMORY_ID, content: "x" });
});

test("로컬(--no-remote): id 자리 오염(배열 값 뒤 인자)·positional/JSON id 동시 지정 → 핸들러 실행 전에 exit 2", async () => {
  const stray = await runCli(
    ["--no-remote", "update", "--input", "-", "--tags", "a", "STRAY-TAG-VALUE"],
    false,
    {},
    false,
    UPDATE_JSON_WITH_ID,
  );
  assert.equal(stray.code, 2, stray.stderr);
  assert.match(stray.stderr, /배열 옵션\(--tags\) 값 바로 뒤의 인자가 positional id 자리에 들어왔습니다/);
  assert.match(stray.stderr, /--tags a,b/);
  assert.doesNotMatch(stray.stderr, /STRAY-TAG-VALUE/);

  const conflict = await runCli(
    ["--no-remote", "update", MEMORY_ID, "--input", JSON.stringify({ id: RELATED_ID_A, content: "x" })],
    false,
  );
  assert.equal(conflict.code, 2, conflict.stderr);
  assert.match(conflict.stderr, /id 가 positional 인자와 JSON 입력\(--input\)에 함께 지정됐습니다/);
  assert.match(conflict.stderr, /--tags a,b/);
});
