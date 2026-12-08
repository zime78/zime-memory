/**
 * classifyConnectionError 단위 테스트 — 백엔드 연결 실패(exit 3) 판정의 오탐 방지
 *
 * 검증 범위:
 *  - UUID(메모리 ID) 안의 숫자열(9000/6333/6334)은 포트로 오인하지 않는다.
 *  - 포트는 `host:6333`, `:9000`, `port 9000` 처럼 포트 문맥 + 숫자 경계가 있을 때만 매칭한다.
 *  - 기존 키워드(qdrant·minio·fetch failed·econnrefused 등) 판정은 그대로 유지한다.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { classifyConnectionError } from "../src/cli/exitCodes.js";

test("UUID 안의 9000/6333/6334 숫자열은 연결 실패로 분류하지 않는다", () => {
  assert.equal(
    classifyConnectionError("메모리를 찾을 수 없습니다 (ID: 12349000-6333-4abc-9000-000000009000)"),
    false,
  );
  assert.equal(
    classifyConnectionError(
      JSON.stringify({ success: false, error: "not found", id: "A1B26334-9000-4ABC-8DEF-000000006333" }),
    ),
    false,
  );
  assert.equal(classifyConnectionError(new Error("ID 5f9000aa-0000-4000-8000-000000000000 없음")), false);
});

test("포트 숫자는 경계가 있을 때만 매칭한다 (접두·접미 숫자, JSON 값, 일반 수량은 제외)", () => {
  for (const msg of [
    "total 19000 items",
    "count: 9000",
    '{"matchedCount":9000}',
    "size 16333 bytes",
    "limit :90000",
    "ID 90001 처리 실패",
    "transport 9000 closed",
  ]) {
    assert.equal(classifyConnectionError(msg), false, msg);
  }
});

test("host:port / :port / port N 문맥의 Qdrant·MinIO 포트는 연결 실패로 분류한다", () => {
  for (const msg of [
    "request to http://10.0.0.5:6333/collections failed",
    "upstream localhost:6334 closed",
    "s3 endpoint 10.0.0.5:9000 unreachable",
    "backend :9000 closed",
    "listening port 9000 closed",
    "Port: 6333 closed",
    "[::1]:6334 reset",
  ]) {
    assert.equal(classifyConnectionError(msg), true, msg);
  }
});

test("기존 연결 계열 키워드 판정은 유지된다", () => {
  for (const msg of [
    "Qdrant 요청 실패",
    "MinIO bucket 접근 실패",
    "TypeError: fetch failed",
    "connect ECONNREFUSED 127.0.0.1:7330",
    "getaddrinfo ENOTFOUND memory.example.invalid",
    "OpenAI 호환 임베딩 요청 실패",
    "file is not a database",
  ]) {
    assert.equal(classifyConnectionError(msg), true, msg);
  }
  assert.equal(classifyConnectionError("검색 핸들러 실패"), false);
});
