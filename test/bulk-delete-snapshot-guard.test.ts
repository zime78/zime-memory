/**
 * memory_bulk_delete 사전 스냅샷 게이트 테스트
 *
 * bulk-delete 는 Qdrant point 를 영구 삭제(hard delete)하므로 사전 스냅샷이 유일한 복구 지점이다.
 *   - 스냅샷 실패 → 삭제 요청을 한 건도 보내지 않고 errorResponse 로 중단
 *   - 스냅샷 성공 → 기존 hard-delete 동작 유지 (스냅샷 → 삭제 순서)
 *
 * 외부 의존 제거: confirm-guards.test.ts 와 같은 방식으로 Qdrant 를 로컬 HTTP 스텁으로 대체한다.
 *  - qdrantService 는 import 시점 config 로 클라이언트를 만들므로 QDRANT_URL 설정 "이후" 동적 import
 *  - @qdrant/js-client-rest 가 주입하는 npm undici Agent dispatcher 와 구현을 맞추려고
 *    globalThis.fetch 를 npm undici fetch 로 교체한다 (파일별 별도 프로세스라 다른 테스트 무영향)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetch as undiciFetch } from "undici";

let bulkDeleteMod: typeof import("../src/tools/memoryBulkDelete.js");

/** 스텁이 받은 요청 기록 — "METHOD /path" 형식 */
const receivedRequests: string[] = [];
/** 스냅샷 생성 요청에 돌려줄 HTTP 상태 (테스트별로 전환) */
let snapshotStatus = 500;
let stub: http.Server;
const originalFetch = globalThis.fetch;

before(async () => {
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  stub = http.createServer((req, res) => {
    receivedRequests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.includes("/points/count")) {
        res.end(JSON.stringify({ status: "ok", time: 0.001, result: { count: 3 } }));
        return;
      }
      if (req.method === "POST" && req.url?.includes("/snapshots")) {
        res.statusCode = snapshotStatus;
        res.end(
          snapshotStatus === 200
            ? JSON.stringify({ status: "ok", time: 0, result: { name: "pre-bulk.snapshot", size: 1 } })
            : JSON.stringify({ status: { error: "disk full" }, time: 0 }),
        );
        return;
      }
      res.end(JSON.stringify({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stub.unref();
  process.env.QDRANT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  delete process.env.ZIME_REMOTE;
  bulkDeleteMod = await import("../src/tools/memoryBulkDelete.js");
});

after(() => {
  globalThis.fetch = originalFetch;
  stub.closeAllConnections?.();
  stub.close();
});

/**
 * ToolResponse 의 JSON 본문을 파싱한다 (테스트 헬퍼).
 *
 * @param res - 도구 핸들러 응답
 */
function parseBody(res: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

test("bulk-delete: 사전 스냅샷 실패 → errorResponse 로 중단, delete 요청 미발사", async () => {
  receivedRequests.length = 0;
  snapshotStatus = 500;
  const args = bulkDeleteMod.memoryBulkDeleteSchema.parse({ category: "note", confirm: "DELETE" });
  const resp = await bulkDeleteMod.memoryBulkDelete(args);

  assert.equal(resp.isError, true);
  const body = parseBody(resp);
  assert.equal(body.success, false);
  assert.match(String(body.error), /^사전 스냅샷 실패로 일괄 삭제를 중단했습니다: /);
  assert.match(String(body.error), /HTTP 500/);
  assert.ok(receivedRequests.some((r) => r.startsWith("POST") && r.includes("/snapshots")));
  assert.equal(
    receivedRequests.some((r) => r.includes("/points/delete")),
    false,
    "스냅샷 실패 시 삭제 요청이 나가면 안 된다",
  );
});

test("bulk-delete: 사전 스냅샷 성공 → 기존대로 hard delete 수행 (스냅샷 → 삭제 순서)", async () => {
  receivedRequests.length = 0;
  snapshotStatus = 200;
  const args = bulkDeleteMod.memoryBulkDeleteSchema.parse({ category: "note", confirm: "DELETE" });
  const resp = await bulkDeleteMod.memoryBulkDelete(args);

  assert.equal(resp.isError, undefined);
  const body = parseBody(resp);
  assert.equal(body.success, true);
  assert.equal(body.deletedCount, 3);
  const snapIdx = receivedRequests.findIndex((r) => r.includes("/snapshots"));
  const delIdx = receivedRequests.findIndex((r) => r.includes("/points/delete"));
  assert.ok(snapIdx >= 0 && delIdx > snapIdx, `스냅샷 후 삭제여야 한다: ${receivedRequests.join(" | ")}`);
});
