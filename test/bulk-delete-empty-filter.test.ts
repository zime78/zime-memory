/**
 * C1 — bulk-delete 빈 필터 회귀 테스트
 *
 * 결함: `tags: []`(CLI `--tags ,` 는 CSV 분할 후 빈 배열)가 "필터 최소 1개" refine 을 통과하고, buildFilter 는
 * 빈 tags 를 건너뛰어 store 조건만 남은 필터로 **스토어 전체를 영구 삭제**했다(공백뿐인 태그는 원문 일치라 대개 0건).
 *
 * 검증:
 *   1. 스키마 — 빈 배열·공백 태그는 필터로 치지 않고 거부, 유효 태그는 공백뿐인 값만 빼고 원문 유지
 *   2. CLI — `bulk-delete --tags , --confirm DELETE` 가 exit 2 로 끝나고 Qdrant 에 요청을 보내지 않음
 *   3. deleteByFilter 심층 방어 — store 외 좁히는 조건이 없는 필터는 Qdrant delete 요청 전에 거부
 *
 * Qdrant 는 로컬 HTTP 스텁으로 대체한다(confirm-guards.test.ts 와 같은 방식 — QDRANT_URL 설정 후 동적 import,
 * @qdrant/js-client-rest 의 undici dispatcher 와 맞추려고 globalThis.fetch 를 npm undici fetch 로 교체).
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { fetch as undiciFetch } from "undici";

let bulkDeleteMod: typeof import("../src/tools/memoryBulkDelete.js");
let qdrantMod: typeof import("../src/services/qdrantService.js");

/** 스텁이 받은 요청 기록 — "METHOD /path" 형식 */
const receivedRequests: string[] = [];
let stub: http.Server;
let stubUrl = "";
const originalFetch = globalThis.fetch;
/** spawn 한 CLI 가 쓰는 임시 루트 (SQLCipher·큐·안전백업 경로 격리) */
const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-bulk-delete-empty-"));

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
      res.end(JSON.stringify({ status: "ok", time: 0, result: { operation_id: 1, status: "completed" } }));
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  stub.unref();
  stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  process.env.QDRANT_URL = stubUrl;
  delete process.env.ZIME_REMOTE;
  bulkDeleteMod = await import("../src/tools/memoryBulkDelete.js");
  qdrantMod = await import("../src/services/qdrantService.js");
});

after(() => {
  globalThis.fetch = originalFetch;
  stub.closeAllConnections?.();
  stub.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * 로컬 모드 CLI 를 실행하고 종료 코드·stderr 를 돌려준다 (백엔드 env 는 스텁·임시 경로로 격리).
 *
 * @param args - 하위 명령과 옵션
 */
function runLocalCli(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx/esm", path.resolve("src/cli/main.ts"), ...args],
      {
        cwd: process.cwd(),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ZIME_REMOTE: "false",
          QDRANT_URL: stubUrl,
          EMBEDDING_BASE_URL: "http://127.0.0.1:1/v1",
          MINIO_ACCESS_KEY: "",
          MINIO_SECRET_KEY: "",
          TYPESENSE_ENABLED: "false",
          JIRA_MEM_ENABLED: "false",
          VAULTWARDEN_ENABLED: "false",
          ZIME_ENCRYPTION_KEY: "",
          SQLCIPHER_DB_PATH: path.join(tmpRoot, "secrets.db"),
          ZIME_SAFETY_BACKUP_DIR: path.join(tmpRoot, "safety-backups"),
          ZIME_JOB_QUEUE_DIR: path.join(tmpRoot, "queue"),
          ZIME_ASYNC_SYNC: "false",
          CACHE_ENABLED: "false",
        },
      },
    );
    const err: Buffer[] = [];
    child.stdout.resume();
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("close", (code) => resolve({ code, stderr: Buffer.concat(err).toString("utf8") }));
  });
}

test("bulk-delete 스키마: tags [] · 공백 태그만 있으면 필터 없음으로 보고 거부", () => {
  const schema = bulkDeleteMod.memoryBulkDeleteSchema;
  assert.equal(schema.safeParse({ tags: [], confirm: "DELETE" }).success, false, "빈 배열은 필터가 아니다");
  assert.equal(schema.safeParse({ tags: ["", "   "], confirm: "DELETE" }).success, false, "공백 태그는 필터가 아니다");
  assert.equal(schema.safeParse({ store: "images", tags: [" "] }).success, false);
});

test("bulk-delete 스키마: 공백뿐인 태그만 버리고 남는 태그는 원문 유지, 다른 필터가 있으면 빈 tags 는 무시", () => {
  const schema = bulkDeleteMod.memoryBulkDeleteSchema;
  const normalized = schema.safeParse({ tags: [" ops ", "", "  "] });
  assert.equal(normalized.success, true);
  // 비어 있지 않은 태그를 trim 하면 저장·list 와 다른 대상을 지운다(RF15) — bulk-delete-tag-exact-match.test.ts
  assert.deepEqual(normalized.success && normalized.data.tags, [" ops "]);

  const withCategory = schema.safeParse({ category: "note", tags: [] });
  assert.equal(withCategory.success, true, "category 가 유효 필터이므로 통과");
  assert.equal(withCategory.success && withCategory.data.tags, undefined, "빈 tags 는 필터에서 빠져야 한다");
});

test("CLI bulk-delete --tags , --confirm DELETE → exit 2, Qdrant 요청 없음", async () => {
  receivedRequests.length = 0;
  const r = await runLocalCli(["bulk-delete", "--tags", ",", "--confirm", "DELETE"]);
  assert.equal(r.code, 2, `입력 오류(exit 2)여야 한다 — stderr: ${r.stderr}`);
  assert.match(r.stderr, /입력 검증 실패/);
  assert.deepEqual(receivedRequests, [], "count·snapshot·delete 어떤 요청도 나가면 안 된다");
});

test("deleteByFilter 심층 방어: store 외 조건이 없는 필터는 delete 요청 전에 거부", async () => {
  receivedRequests.length = 0;
  for (const filter of [
    { store: "general" },
    { store: "general", tags: [] as string[] },
    { store: "files", tags: ["  ", ""] },
  ]) {
    await assert.rejects(
      qdrantMod.deleteByFilter(filter),
      /필터/,
      `전체 삭제가 될 필터는 거부해야 한다: ${JSON.stringify(filter)}`,
    );
  }
  assert.equal(
    receivedRequests.some((r) => r.includes("/points/delete")),
    false,
    "거부된 필터로 delete 요청이 나가면 안 된다",
  );
});

test("deleteByFilter: 유효 필터(category)는 기존대로 삭제 요청을 보낸다 (가드 오탐 없음)", async () => {
  receivedRequests.length = 0;
  await qdrantMod.deleteByFilter({ store: "general", category: "note" });
  assert.ok(receivedRequests.some((r) => r.startsWith("POST") && r.includes("/points/delete")));
});
