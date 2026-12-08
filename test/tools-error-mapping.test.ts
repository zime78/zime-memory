/**
 * mapHandlerError 단위 테스트 (코드 리뷰 후속 작업 1 — 413 vs 500 매핑 고정).
 * FileSizeExceededError(images/files store 업로드 시 파일 크기 초과)는 413 payload_too_large 로,
 * 그 외 예외는 기존과 동일하게 500 internal_error/handler_threw 로 매핑되는지 검증한다.
 * Hono 앱(createApp)이나 MinIO 연결 없이도 "오류 식별 로직"만 순수 함수 단위로 고정한다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "zod";

import { mapHandlerError, registerToolsRoutes } from "../src/api/routes/tools.js";
import { FileSizeExceededError } from "../src/services/stores/fileOps.js";
import type { ToolDefinition } from "../src/tools/registry.js";

function createRouteTestApp(onCall: () => void): OpenAPIHono {
  const app = new OpenAPIHono();
  const tool: ToolDefinition = {
    name: "memory_test_empty",
    description: "라우트 입력 파싱 테스트",
    schema: z.object({}),
    handler: async () => {
      onCall();
      return { content: [{ type: "text", text: "{}" }] };
    },
  };
  registerToolsRoutes(app, [tool]);
  return app;
}

test("FileSizeExceededError 는 413 payload_too_large 로 매핑된다 (실제 재현값 기반)", () => {
  // 2026-07-30 실측 재현: 53.4MB 업로드가 당시 50MB 상한 초과로 실패했던 값
  const err = new FileSizeExceededError(55979602, 52428800);
  const { status, body } = mapHandlerError(err);

  assert.equal(status, 413);
  assert.equal(body.error, "payload_too_large");
  assert.equal(
    body.message,
    "파일 크기(55979602 bytes)가 제한(52428800 bytes)을 초과합니다.",
  );
  // body-limit 미들웨어(server.ts)의 413 응답 형태와 맞춰 reason 필드는 없어야 한다.
  assert.equal(body.reason, undefined);
});

test("FileSizeExceededError 는 actualBytes/limitBytes/code 필드를 보존한다", () => {
  const err = new FileSizeExceededError(600, 500);
  assert.equal(err.name, "FileSizeExceededError");
  assert.equal(err.code, "file_size_exceeded");
  assert.equal(err.actualBytes, 600);
  assert.equal(err.limitBytes, 500);
  assert.ok(err instanceof Error);
});

test("일반 Error 는 기존과 동일하게 500 internal_error/handler_threw 로 매핑된다 (동작 변화 없음)", () => {
  const err = new Error("boom");
  const { status, body } = mapHandlerError(err);

  assert.equal(status, 500);
  assert.equal(body.error, "internal_error");
  assert.equal(body.reason, "handler_threw");
  assert.equal(body.message, "boom");
});

test("Error 가 아닌 throw 값도 안전하게 문자열화되어 500 으로 매핑된다", () => {
  const { status, body } = mapHandlerError("문자열 throw");

  assert.equal(status, 500);
  assert.equal(body.error, "internal_error");
  assert.equal(body.message, "문자열 throw");
});

test("malformed JSON은 400 invalid_json으로 끝나며 도구를 호출하지 않는다", async () => {
  let calls = 0;
  const app = createRouteTestApp(() => {
    calls += 1;
  });

  for (const body of ["{bad", " \n\t"]) {
    const response = await app.request("/tools/memory_test_empty", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "bad_request",
      reason: "invalid_json",
      message: "요청 body가 올바른 JSON이 아닙니다.",
    });
  }
  assert.equal(calls, 0);
});

test("빈 body와 명시적 빈 객체는 기존처럼 빈 입력 도구를 호출한다", async () => {
  let calls = 0;
  const app = createRouteTestApp(() => {
    calls += 1;
  });

  const emptyBody = await app.request("/tools/memory_test_empty", { method: "POST" });
  const emptyObject = await app.request("/tools/memory_test_empty", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });

  assert.equal(emptyBody.status, 200);
  assert.equal(emptyObject.status, 200);
  assert.equal(calls, 2);
});
