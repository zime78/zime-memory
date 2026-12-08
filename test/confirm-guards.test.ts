/**
 * P2-11 ③ — confirm 가드 4종의 거부 경로 테스트.
 *
 * 비가역 작업 4종이 확인 문구 미일치 시 반드시 거부(preview-only)되는지 검증한다.
 *   - memory_reindex     : confirm "CONFIRM" (Zod z.literal)
 *   - memory_hard_purge  : confirm "PURGE"   (Zod z.literal)
 *   - memory_restore     : action=restore-sqlcipher 의 confirm "RESTORE" (런타임 가드)
 *   - memory_bulk_delete : confirm "DELETE"  (런타임 가드 — 미일치 시 preview 만 반환)
 *
 * 외부 서비스(Qdrant/MinIO/임베딩 서버) 의존 제거 전략:
 *   - reindex/hard-purge: schema.safeParse 수준에서 Zod 거부를 직접 검증 (도구 실행 없음)
 *   - restore-sqlcipher: confirm 가드가 FS/서비스 접근 이전의 early-return 이므로 직접 호출
 *   - bulk-delete: 가드 앞단의 countByFilter(Qdrant) 를 로컬 HTTP 스텁으로 대체하고,
 *     거부 시 delete/snapshot 요청이 한 건도 발사되지 않음을 스텁 수신 로그로 검증
 *
 * 주의: qdrantService 는 모듈 import 시점에 config.qdrant.url 로 클라이언트 싱글턴을
 * 생성하므로, QDRANT_URL 을 스텁 주소로 설정한 "이후" before() 훅에서 동적 import 한다.
 *
 * fetch 구현 정렬(Node 26 호환): @qdrant/js-client-rest 는 npm undici@6 의 Agent 를
 * fetch `dispatcher` 옵션으로 항상 주입하는데, Node 26 내장 fetch(내부 undici 8)는
 * 신형 핸들러 인터페이스를 사용하므로 undici@6 Agent 가 "invalid onError method" 로
 * 거부한다(패키지 engines 는 20~24). 테스트에서는 dispatcher 와 동일 메이저인
 * npm undici@6 의 fetch 로 globalThis.fetch 를 교체하여 구현·디스패처를 정렬한다.
 * (node:test 는 파일별 별도 프로세스로 실행되므로 다른 테스트 파일에 영향 없음)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fetch as undiciFetch } from "undici";

/* 동적 import 모듈 보관 — 타입은 type-only import() 로 유지, 런타임 로드는 before() 에서 */
let reindexMod: typeof import("../src/tools/memoryReindex.js");
let hardPurgeMod: typeof import("../src/tools/memoryHardPurge.js");
let restoreMod: typeof import("../src/tools/memoryRestore.js");
let bulkDeleteMod: typeof import("../src/tools/memoryBulkDelete.js");

/** MCP ToolResponse 최소 형태 (응답 파싱용 로컬 타입) */
interface ToolResp {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}

/** Qdrant HTTP 스텁이 수신한 요청 기록 — "METHOD /path" 형식 */
const receivedRequests: string[] = [];
let stub: http.Server;
/** 교체 전 원본 globalThis.fetch 보관 (after 훅에서 복원) */
const originalFetch = globalThis.fetch;

before(async () => {
  /* ── Node 26 내장 fetch ↔ undici@6 Agent dispatcher 비호환 회피 ──
   * Qdrant 클라이언트가 주입하는 undici@6 Agent 와 동일 메이저의 fetch 로 정렬한다. */
  globalThis.fetch = undiciFetch as unknown as typeof fetch;
  /* ── Qdrant 로컬 스텁 기동: count 요청만 고정값(3건)으로 응답 ── */
  stub = http.createServer((req, res) => {
    receivedRequests.push(`${req.method} ${req.url}`);
    req.resume(); /* 요청 body 소비 — keep-alive 소켓 재사용 안정화 */
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET" && req.url === "/") {
        /* QdrantClient 버전 호환성 체크 응답 */
        res.end(
          JSON.stringify({ title: "qdrant - vector search engine", version: "1.17.0" })
        );
        return;
      }
      if (req.url?.includes("/points/count")) {
        res.end(JSON.stringify({ status: "ok", time: 0.001, result: { count: 3 } }));
        return;
      }
      res.end(JSON.stringify({ status: "ok", time: 0, result: {} }));
    });
  });
  await new Promise<void>((resolve) => {
    stub.listen(0, "127.0.0.1", resolve);
  });
  stub.unref();
  process.env.QDRANT_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  /* 원격 위임 경로 차단 — 로컬 스텁으로만 동작하도록 고정 */
  delete process.env.ZIME_REMOTE;

  /* env 설정 이후 동적 import — qdrantService 싱글턴이 스텁 URL 로 생성된다 */
  reindexMod = await import("../src/tools/memoryReindex.js");
  hardPurgeMod = await import("../src/tools/memoryHardPurge.js");
  restoreMod = await import("../src/tools/memoryRestore.js");
  bulkDeleteMod = await import("../src/tools/memoryBulkDelete.js");
});

after(() => {
  /* 교체했던 globalThis.fetch 를 원본으로 복원한다 */
  globalThis.fetch = originalFetch;
  stub.closeAllConnections?.();
  stub.close();
});

/** ToolResponse 의 JSON 본문을 파싱한다 (테스트 헬퍼) */
function parseBody(res: unknown): Record<string, unknown> {
  const r = res as ToolResp;
  return JSON.parse(r.content[0].text) as Record<string, unknown>;
}

/* ─── 1. memory_reindex — confirm: z.literal("CONFIRM") ─── */

test("reindex: confirm 누락 → Zod 단계 거부", () => {
  assert.equal(reindexMod.memoryReindexSchema.safeParse({}).success, false);
});

test("reindex: confirm 미일치(소문자/유사어/공백 포함) → Zod 단계 거부", () => {
  assert.equal(reindexMod.memoryReindexSchema.safeParse({ confirm: "confirm" }).success, false);
  assert.equal(reindexMod.memoryReindexSchema.safeParse({ confirm: "YES" }).success, false);
  assert.equal(reindexMod.memoryReindexSchema.safeParse({ confirm: "CONFIRM " }).success, false);
});

test("reindex: confirm 'CONFIRM' 정확 일치 → 통과 (가드 오탐 없음)", () => {
  assert.equal(reindexMod.memoryReindexSchema.safeParse({ confirm: "CONFIRM" }).success, true);
});

/* ─── 2. memory_hard_purge — confirm: z.literal("PURGE") ─── */

/** Zod uuid 검증을 통과하는 유효한 v4 UUID (실존 데이터와 무관한 테스트 값) */
const VALID_UUID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

test("hard-purge: confirm 누락/미일치 → Zod 단계 거부", () => {
  assert.equal(
    hardPurgeMod.memoryHardPurgeSchema.safeParse({ id: VALID_UUID }).success,
    false
  );
  assert.equal(
    hardPurgeMod.memoryHardPurgeSchema.safeParse({ id: VALID_UUID, confirm: "purge" }).success,
    false
  );
  assert.equal(
    hardPurgeMod.memoryHardPurgeSchema.safeParse({ id: VALID_UUID, confirm: "DELETE" }).success,
    false
  );
});

test("hard-purge: 유효하지 않은 UUID → Zod 단계 거부", () => {
  assert.equal(
    hardPurgeMod.memoryHardPurgeSchema.safeParse({ id: "not-a-uuid", confirm: "PURGE" }).success,
    false
  );
});

test("hard-purge: confirm 'PURGE' + 유효 UUID → 통과 (가드 오탐 없음)", () => {
  const parsed = hardPurgeMod.memoryHardPurgeSchema.safeParse({
    id: VALID_UUID,
    confirm: "PURGE",
  });
  assert.equal(parsed.success, true);
});

/* ─── 3. memory_restore — action=restore-sqlcipher 의 런타임 confirm 가드 ─── */

test("restore-sqlcipher: confirm 미일치 → 복원 없이 거부 응답 (RESTORE 안내)", async () => {
  for (const wrong of [undefined, "restore", "YES"]) {
    const args = restoreMod.memoryRestoreSchema.parse({
      action: "restore-sqlcipher",
      backupFile: "safety-backup.db",
      ...(wrong === undefined ? {} : { confirm: wrong }),
    });
    const body = parseBody(await restoreMod.memoryRestore(args));
    assert.equal(body.success, false, `confirm=${String(wrong)} 은 거부되어야 한다`);
    assert.match(String(body.message), /RESTORE/);
  }
});

test("restore-sqlcipher: backupFile 누락 → 에러 응답 (confirm 이전 가드)", async () => {
  const args = restoreMod.memoryRestoreSchema.parse({
    action: "restore-sqlcipher",
    confirm: "RESTORE",
  });
  const res = (await restoreMod.memoryRestore(args)) as ToolResp;
  assert.equal(res.isError, true);
  assert.match(String(parseBody(res).error), /backupFile/);
});

test("restore-sqlcipher: confirm 'RESTORE' 일치 시 가드 통과 — 미존재 백업 파일은 다음 단계에서 안전 중단", async () => {
  const args = restoreMod.memoryRestoreSchema.parse({
    action: "restore-sqlcipher",
    backupFile: "zime-test-nonexistent-backup-19283746.db",
    confirm: "RESTORE",
  });
  const res = (await restoreMod.memoryRestore(args)) as ToolResp;
  /* confirm 가드는 통과했고, 파일 미존재 검사에서 중단된다 (실제 복원/덮어쓰기 없음) */
  assert.equal(res.isError, true);
  assert.match(String(parseBody(res).error), /백업 파일을 찾을 수 없습니다/);
});

/* ─── 4. memory_bulk_delete — 런타임 confirm "DELETE" 가드 (preview-only) ─── */

test("bulk-delete: 필터 0개 → Zod refine 거부 (전체 삭제 방지)", () => {
  const r = bulkDeleteMod.memoryBulkDeleteSchema.safeParse({ confirm: "DELETE" });
  assert.equal(r.success, false);
});

test("bulk-delete: confirm 누락 → preview-only 거부 + delete 미발사", async () => {
  receivedRequests.length = 0;
  const args = bulkDeleteMod.memoryBulkDeleteSchema.parse({ category: "note" });
  const body = parseBody(await bulkDeleteMod.memoryBulkDelete(args));

  assert.equal(body.success, false);
  assert.equal(body.preview, true);
  assert.equal(body.matchedCount, 3); /* 스텁 count 응답값 */
  assert.match(String(body.message), /DELETE/);

  /* 스텁 수신 로그 — count 만 호출되고 delete/snapshot 은 한 건도 발사되지 않아야 한다 */
  assert.ok(receivedRequests.some((r) => r.includes("/points/count")));
  assert.equal(
    receivedRequests.some((r) => r.includes("/points/delete") || r.includes("/snapshots")),
    false
  );
});

test("bulk-delete: confirm 'delete'(소문자 미일치) → preview-only 거부 + delete 미발사", async () => {
  receivedRequests.length = 0;
  const args = bulkDeleteMod.memoryBulkDeleteSchema.parse({
    category: "note",
    confirm: "delete",
  });
  const body = parseBody(await bulkDeleteMod.memoryBulkDelete(args));

  assert.equal(body.success, false);
  assert.equal(body.preview, true);
  assert.equal(
    receivedRequests.some((r) => r.includes("/points/delete") || r.includes("/snapshots")),
    false
  );
});
