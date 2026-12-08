/**
 * C4 — hard-purge store 불일치 가드 회귀 테스트
 *
 * 결함: 사전 조회 뒤 assertStoreMatches 가 던진 "store mismatch" 를 같은 try/catch 가 errors[] 로 삼키고
 * Qdrant hard-delete 를 계속 진행해, 다른 store 의 메모리를 지우고도 success=true 를 돌려줬다
 * (예: `hard-purge <general id> --store images` → general 메모리 영구 삭제 + MinIO 는 건드리지 않음).
 *
 * 검증 (Qdrant 로컬 HTTP 스텁):
 *   - store 불일치 → 삭제 요청 없이 errorResponse(isError) 로 중단 (images·secrets 요청 모두)
 *   - 사전 조회 실패(Qdrant 500) → store 를 검증할 수 없으므로 삭제 요청 없이 중단
 *   - store 일치 → 기존대로 hard-delete 수행 (가드 오탐 없음)
 */
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetch as undiciFetch } from "undici";

const MEMORY_ID = "33333333-3333-4333-8333-333333333333";

let hardPurgeMod: typeof import("../src/tools/memoryHardPurge.js");

/** 스텁이 받은 요청 기록 — "METHOD /path" 형식 */
const receivedRequests: string[] = [];
/** retrieve 응답에 담을 payload.store 값 (null 이면 retrieve 를 500 으로 실패시킨다) */
let storedStore: string | null = "general";
let stub: http.Server;
const originalFetch = globalThis.fetch;

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  stub = http.createServer((req, res) => {
    receivedRequests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "POST" && /\/collections\/[^/]+\/points$/.test(pathname)) {
        if (storedStore === null) {
          res.statusCode = 500;
          res.end(JSON.stringify({ status: { error: "qdrant down" }, time: 0 }));
          return;
        }
        res.end(JSON.stringify({
          status: "ok",
          time: 0,
          result: [{ id: MEMORY_ID, payload: { content: "보호 대상", store: storedStore } }],
        }));
        return;
      }
      res.end(JSON.stringify({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stub.unref();
  process.env.QDRANT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.QDRANT_TIMEOUT_MS = "2000";
  process.env.MINIO_ACCESS_KEY = "";
  process.env.MINIO_SECRET_KEY = "";
  process.env.ZIME_ENCRYPTION_KEY = "";
  delete process.env.ZIME_REMOTE;
  hardPurgeMod = await import("../src/tools/memoryHardPurge.js");
});

after(() => {
  globalThis.fetch = originalFetch;
  stub.closeAllConnections?.();
  stub.close();
});

beforeEach(() => {
  receivedRequests.length = 0;
  storedStore = "general";
});

/**
 * ToolResponse 의 JSON 본문을 파싱한다 (테스트 헬퍼).
 *
 * @param res - 도구 핸들러 응답
 */
function parseBody(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

/** 스텁 기록에 point 삭제 요청이 있는지 */
function sawDelete(): boolean {
  return receivedRequests.some((r) => r.includes("/points/delete"));
}

for (const requested of ["images", "secrets"] as const) {
  test(`store 불일치(general 메모리를 --store ${requested} 로 요청) → 삭제 없이 오류로 중단`, async () => {
    const args = hardPurgeMod.memoryHardPurgeSchema.parse({ id: MEMORY_ID, confirm: "PURGE", store: requested });
    const resp = await hardPurgeMod.memoryHardPurge(args);

    assert.equal(resp.isError, true, "store 불일치는 성공으로 보고하면 안 된다");
    assert.match(String(parseBody(resp).error), /store mismatch: requested=/);
    assert.equal(sawDelete(), false, "불일치 시 Qdrant point 삭제 요청이 나가면 안 된다");
  });
}

test("사전 조회 실패(Qdrant 500) → store 를 검증할 수 없으므로 삭제 없이 중단", async () => {
  storedStore = null;
  const args = hardPurgeMod.memoryHardPurgeSchema.parse({ id: MEMORY_ID, confirm: "PURGE", store: "general" });
  const resp = await hardPurgeMod.memoryHardPurge(args);

  assert.equal(resp.isError, true);
  assert.equal(sawDelete(), false, "검증 못 한 대상에 삭제 요청이 나가면 안 된다");
});

test("store 일치 → 기존대로 Qdrant hard-delete 수행 (가드 오탐 없음)", async () => {
  const args = hardPurgeMod.memoryHardPurgeSchema.parse({ id: MEMORY_ID, confirm: "PURGE", store: "general" });
  const resp = await hardPurgeMod.memoryHardPurge(args);

  assert.equal(resp.isError, undefined);
  const body = parseBody(resp);
  assert.equal(body.success, true);
  assert.deepEqual((body.deletedFrom as Record<string, unknown>).qdrant, true);
  assert.equal(sawDelete(), true);
});
