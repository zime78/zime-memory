import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  validateTransport,
  callRemoteTool,
  callRemoteToolRaw,
  toRemoteToolResponse,
  remoteCallExitCode,
  RemoteCallError,
  REMOTE_FAILURE_HINT,
} from "../src/cli/remoteClient.js";
import { classifyConnectionError } from "../src/cli/exitCodes.js";

test("remote transport allows https for named hosts", () => {
  assert.doesNotThrow(() => validateTransport("https://memory.example.invalid/tools/memory_save", "memory_save"));
});

test("remote transport allows http only for loopback names", () => {
  assert.doesNotThrow(() => validateTransport("http://localhost:3123/tools/memory_save", "memory_save"));
  assert.doesNotThrow(() => validateTransport("http://127.0.0.1:3123/tools/memory_save", "memory_save"));
});

test("remote transport rejects http named hosts", () => {
  assert.throws(
    () => validateTransport("http://memory.example.invalid/tools/memory_save", "memory_save"),
    /http:\/\/.*loopback|수신된 호스트: mac\.zime\.kr/,
  );
});

test("remote transport rejects unsupported protocols", () => {
  assert.throws(
    () => validateTransport("ftp://localhost/tools/memory_save", "memory_save"),
    /지원하지 않는 프로토콜/,
  );
});

// ─── envelope 정규화 (toRemoteToolResponse) ────────────────────────────────

test("toRemoteToolResponse: envelope text 원문과 isError 를 보존한다", () => {
  const text = JSON.stringify({ success: false, error: "boom" });
  const resp = toRemoteToolResponse({ content: [{ type: "text", text }], isError: true });
  assert.deepEqual(resp, { content: [{ type: "text", text }], isError: true });
});

test("toRemoteToolResponse: isError 없는 envelope(success:false preview 포함)는 성공으로 둔다", () => {
  const text = JSON.stringify({ success: false, preview: true });
  const resp = toRemoteToolResponse({ content: [{ type: "text", text }] });
  assert.equal(resp.isError, undefined);
  assert.equal(resp.content[0].text, text);
});

test("toRemoteToolResponse: envelope 가 아닌 JSON 은 JSON 문자열로 감싼다", () => {
  const resp = toRemoteToolResponse({ ok: true, total: 5 });
  assert.deepEqual(resp, { content: [{ type: "text", text: '{"ok":true,"total":5}' }] });
});

// ─── callRemoteToolRaw / callRemoteTool (모의 API 서버) ─────────────────────

/**
 * 고정 응답을 돌려주는 모의 API 서버를 띄우고, ZIME_API_URL/KEY 를 그 주소로 바꾼 채 fn 을 실행한다.
 * 종료 시 서버와 env 를 원래대로 되돌린다.
 *
 * @param status - 응답 HTTP 상태 코드 (`"hang"` 이면 응답하지 않아 클라이언트 timeout 을 재현)
 * @param body - 응답 본문 (문자열은 JSON 이 아닌 원문 그대로, 그 외는 JSON 직렬화)
 * @param fn - 서버 기동 중 실행할 검증 본문
 */
async function withMockApi(status: number | "hang", body: unknown, fn: () => Promise<void>): Promise<void> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (status === "hang") return;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const prevUrl = process.env.ZIME_API_URL;
  const prevKey = process.env.ZIME_API_KEY;
  process.env.ZIME_API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ZIME_API_KEY = "dummy-test-key";
  try {
    await fn();
  } finally {
    if (prevUrl === undefined) delete process.env.ZIME_API_URL;
    else process.env.ZIME_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.ZIME_API_KEY;
    else process.env.ZIME_API_KEY = prevKey;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("callRemoteToolRaw 는 envelope 원형(isError 포함)을, callRemoteTool 은 기존처럼 unwrap 결과를 반환", async () => {
  const payload = { success: false, error: "handler failed" };
  const env = { content: [{ type: "text", text: JSON.stringify(payload) }], isError: true };
  await withMockApi(200, env, async () => {
    assert.deepEqual(await callRemoteToolRaw("memory_get", {}), env);
    assert.deepEqual(await callRemoteTool("memory_get", {}), payload);
  });
});

// ─── 실패 안내문 (A2) ──────────────────────────────────────────────────────

test("실패 안내문은 퇴역한 직결 SSH 모드를 안내하지 않고 연결 실패로 오분류되지 않는다", () => {
  assert.doesNotMatch(REMOTE_FAILURE_HINT, /direct SSH|unset ZIME_REMOTE/);
  assert.match(REMOTE_FAILURE_HINT, /zime-memory --remote --json stats/);
  assert.match(REMOTE_FAILURE_HINT, /--no-remote .*진단/);
  // 안내문 자체가 연결 계열 키워드를 담으면 HTTP 4xx/5xx 까지 exit 3 으로 오분류된다
  assert.equal(classifyConnectionError(REMOTE_FAILURE_HINT), false);
});

test("연결 계열 HTTP 오류(502/503/504)에만 API 도달성 점검 안내문이 붙고 서버 본문도 남는다", async () => {
  for (const status of [502, 503, 504]) {
    await withMockApi(status, { error: "bad_gateway", message: "upstream down" }, async () => {
      await assert.rejects(
        () => callRemoteToolRaw("memory_stats", {}),
        (err: Error) => {
          assert.match(err.message, new RegExp(`HTTP ${status}`));
          assert.match(err.message, /"message":"upstream down"/);
          assert.ok(err.message.includes(REMOTE_FAILURE_HINT), `HTTP ${status}: 안내문이 붙어야 한다`);
          // 안내문이 붙어도 메시지 키워드 재분류로 종료 코드가 바뀌지 않는다 (종료 코드는 상태로만 결정)
          assert.equal(classifyConnectionError(err), false);
          return true;
        },
      );
    });
  }
});

test("API 가 응답한 HTTP 오류(400/401/403/413/404/500)는 안내문 없이 서버 본문만 남긴다", async () => {
  for (const status of [400, 401, 403, 413, 404, 500]) {
    await withMockApi(status, { error: "mock_error", message: "서버 본문 메시지" }, async () => {
      await assert.rejects(
        () => callRemoteToolRaw("memory_stats", {}),
        (err: Error) => {
          assert.match(err.message, new RegExp(`HTTP ${status}`));
          assert.match(err.message, /"message":"서버 본문 메시지"/, `HTTP ${status}: 서버 본문을 남겨야 한다`);
          assert.ok(!err.message.includes(REMOTE_FAILURE_HINT), `HTTP ${status}: 도달성 점검 안내를 붙이면 안 된다`);
          return true;
        },
      );
    });
  }
});

test("네트워크 실패(닫힌 포트)는 안내문과 함께 연결 실패로 분류된다", async () => {
  // 포트를 잠깐 열었다 닫아 확실히 비어 있는 로컬 포트를 얻는다
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const prevUrl = process.env.ZIME_API_URL;
  const prevKey = process.env.ZIME_API_KEY;
  process.env.ZIME_API_URL = `http://127.0.0.1:${port}`;
  process.env.ZIME_API_KEY = "dummy-test-key";
  try {
    await assert.rejects(
      () => callRemoteToolRaw("memory_stats", {}),
      (err: Error) => {
        assert.match(err.message, /API 네트워크 실패/);
        assert.ok(err.message.includes(REMOTE_FAILURE_HINT));
        assert.equal(classifyConnectionError(err), true);
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.kind, "network");
        assert.equal(remoteCallExitCode(err), 3);
        return true;
      },
    );
  } finally {
    if (prevUrl === undefined) delete process.env.ZIME_API_URL;
    else process.env.ZIME_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.ZIME_API_KEY;
    else process.env.ZIME_API_KEY = prevKey;
  }
});

// ─── 실패 종류(kind) + 종료 코드 매핑 ──────────────────────────────────────

test("remoteCallExitCode: HTTP 400/401/403/413 → 2, 502/503/504 → 3, 그 외 HTTP → 1, network·timeout → 3, config → 2", () => {
  const cases: Array<[RemoteCallError, number]> = [
    [new RemoteCallError("x", 400, "t", "http"), 2],
    [new RemoteCallError("x", 401, "t", "http"), 2],
    [new RemoteCallError("x", 403, "t", "http"), 2],
    [new RemoteCallError("x", 413, "t", "http"), 2],
    [new RemoteCallError("x", 404, "t", "http"), 1],
    [new RemoteCallError("x", 405, "t", "http"), 1],
    [new RemoteCallError("x", 409, "t", "http"), 1],
    [new RemoteCallError("x", 422, "t", "http"), 1],
    [new RemoteCallError("x", 429, "t", "http"), 1],
    [new RemoteCallError("x", 500, "t", "http"), 1],
    [new RemoteCallError("x", 501, "t", "http"), 1],
    [new RemoteCallError("x", 502, "t", "http"), 3],
    [new RemoteCallError("x", 503, "t", "http"), 3],
    [new RemoteCallError("x", 504, "t", "http"), 3],
    [new RemoteCallError("x", 505, "t", "http"), 1],
    [new RemoteCallError("x", 200, "t", "http"), 1],
    [new RemoteCallError("x", undefined, "t", "network"), 3],
    [new RemoteCallError("x", undefined, "t", "timeout"), 3],
    [new RemoteCallError("x", undefined, "t", "config"), 2],
  ];
  for (const [err, expected] of cases) {
    assert.equal(remoteCallExitCode(err), expected, `${err.kind} ${err.statusCode ?? "-"}`);
  }
});

test("remoteCallExitCode: HTTP 500 + reason handler_threw 는 서버 message 만으로 연결 실패(3)/핸들러 에러(1)를 가른다", () => {
  /** 본문 reason 이 handler_threw 인 HTTP 오류(기본 500)를 만든다 — message 는 서버가 보낸 핸들러 예외 메시지 */
  const threw = (message: string | undefined, status = 500): RemoteCallError =>
    new RemoteCallError("x", status, "t", "http", { reason: "handler_threw", message });
  // 백엔드 장애(API 컨테이너는 살아 있음) — 로컬 모드와 같이 3
  assert.equal(remoteCallExitCode(threw("Qdrant 요청 실패: connect ECONNREFUSED 127.0.0.1:6333")), 3);
  assert.equal(remoteCallExitCode(threw("TypeError: fetch failed")), 3);
  // 일반 핸들러 예외·UUID 안의 9000/6333 숫자열·message 누락 → 1
  assert.equal(remoteCallExitCode(threw("검색 핸들러 실패")), 1);
  assert.equal(remoteCallExitCode(threw("메모리를 찾을 수 없습니다 (ID: 12349000-6333-4abc-9000-000000009000)")), 1);
  assert.equal(remoteCallExitCode(threw(undefined)), 1);
  // handler_threw 규칙은 HTTP 500 에만 적용 — 다른 reason 의 500 은 message 에 연결 키워드가 있어도 1
  assert.equal(
    remoteCallExitCode(
      new RemoteCallError("x", 500, "t", "http", { reason: "unknown", message: "Qdrant 요청 실패: fetch failed" }),
    ),
    1,
  );
  assert.equal(remoteCallExitCode(threw("Qdrant 요청 실패: fetch failed", 501)), 1);
  // 메시지 문자열(err.message)의 키워드는 판정에 쓰지 않는다
  assert.equal(remoteCallExitCode(new RemoteCallError("Qdrant fetch failed :6333", 500, "t", "http")), 1);
});

test("RemoteCallError kind 기본값: statusCode 가 있으면 http, 없으면 network", () => {
  assert.equal(new RemoteCallError("x", 500).kind, "http");
  assert.equal(new RemoteCallError("x").kind, "network");
});

test("HTTP 413 응답은 kind http + statusCode 413 (exit 2)", async () => {
  await withMockApi(413, { error: "payload_too_large" }, async () => {
    await assert.rejects(
      () => callRemoteToolRaw("memory_save", {}),
      (err: unknown) => {
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.kind, "http");
        assert.equal(err.statusCode, 413);
        assert.equal(remoteCallExitCode(err), 2);
        return true;
      },
    );
  });
});

test("HTTP 500 handler_threw 본문은 serverError(reason·message)로 파싱되고, 연결 계열 message 면 exit 3", async () => {
  const body = {
    error: "internal_error",
    reason: "handler_threw",
    message: "Qdrant 요청 실패: connect ECONNREFUSED 127.0.0.1:6333",
  };
  await withMockApi(500, body, async () => {
    await assert.rejects(
      () => callRemoteToolRaw("memory_search", {}),
      (err: unknown) => {
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.kind, "http");
        assert.equal(err.statusCode, 500);
        assert.deepEqual(err.serverError, { reason: "handler_threw", message: body.message });
        assert.equal(remoteCallExitCode(err), 3);
        // 백엔드 연결 실패로 분류된 handler_threw 는 연결 계열이므로 점검 안내를 붙인다
        assert.ok(err.message.includes(REMOTE_FAILURE_HINT));
        return true;
      },
    );
  });
});

test("HTTP 500 handler_threw 는 본문 전체가 아닌 message 만 판정 — 다른 필드의 연결 키워드는 무시 (exit 1)", async () => {
  const body = {
    error: "internal_error",
    reason: "handler_threw",
    message: "검색 핸들러 실패",
    hint: "qdrant fetch failed 127.0.0.1:6333",
  };
  await withMockApi(500, body, async () => {
    await assert.rejects(
      () => callRemoteToolRaw("memory_search", {}),
      (err: unknown) => {
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.serverError?.message, "검색 핸들러 실패");
        assert.equal(remoteCallExitCode(err), 1);
        assert.ok(!err.message.includes(REMOTE_FAILURE_HINT));
        return true;
      },
    );
  });
});

test("HTTP 503 비-JSON(프록시 HTML) 본문은 serverError 없이 상태만으로 exit 3", async () => {
  await withMockApi(503, "<html>503 Service Unavailable</html>", async () => {
    await assert.rejects(
      () => callRemoteToolRaw("memory_stats", {}),
      (err: unknown) => {
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.statusCode, 503);
        assert.equal(err.serverError, undefined);
        assert.equal(remoteCallExitCode(err), 3);
        assert.ok(err.message.includes(REMOTE_FAILURE_HINT));
        return true;
      },
    );
  });
});

test("응답 지연으로 인한 timeout(AbortError)은 kind timeout (exit 3)", async () => {
  const prevTimeout = process.env.ZIME_API_TIMEOUT_MS;
  process.env.ZIME_API_TIMEOUT_MS = "200";
  try {
    await withMockApi("hang", null, async () => {
      await assert.rejects(
        () => callRemoteToolRaw("memory_stats", {}),
        (err: unknown) => {
          assert.ok(err instanceof RemoteCallError);
          assert.equal(err.kind, "timeout");
          assert.match(err.message, /timeout/);
          assert.equal(remoteCallExitCode(err), 3);
          assert.ok(err.message.includes(REMOTE_FAILURE_HINT));
          return true;
        },
      );
    });
  } finally {
    if (prevTimeout === undefined) delete process.env.ZIME_API_TIMEOUT_MS;
    else process.env.ZIME_API_TIMEOUT_MS = prevTimeout;
  }
});

test("2xx 인데 JSON 이 아닌 본문은 네트워크 실패가 아닌 HTTP 응답 오류 (kind http, exit 1, 안내 없음)", async () => {
  await withMockApi(200, "<html>proxy error</html>", async () => {
    await assert.rejects(
      () => callRemoteToolRaw("memory_stats", {}),
      (err: unknown) => {
        assert.ok(err instanceof RemoteCallError);
        assert.equal(err.kind, "http");
        assert.equal(err.statusCode, 200);
        assert.equal(remoteCallExitCode(err), 1);
        assert.ok(!err.message.includes(REMOTE_FAILURE_HINT));
        return true;
      },
    );
  });
});

test("transport 보안 위반·env 누락은 kind config (exit 2)", async () => {
  assert.throws(
    () => validateTransport("http://memory.example.invalid:9000/tools/memory_save", "memory_save"),
    (err: unknown) => err instanceof RemoteCallError && err.kind === "config" && remoteCallExitCode(err) === 2,
  );
  const prevUrl = process.env.ZIME_API_URL;
  delete process.env.ZIME_API_URL;
  try {
    await assert.rejects(
      () => callRemoteToolRaw("memory_stats", {}),
      (err: unknown) => err instanceof RemoteCallError && err.kind === "config",
    );
  } finally {
    if (prevUrl !== undefined) process.env.ZIME_API_URL = prevUrl;
  }
});
