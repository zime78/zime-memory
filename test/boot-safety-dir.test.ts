/**
 * RF18 — N2 안전백업 디렉터리 기동 배선 스모크 테스트 (API 서버·데몬).
 *
 * 공백(후보 빌드): api/server.ts·cli/daemon.ts 의 `ensureSafetyBackupDir()` 호출을 지워도(뮤테이션 M28·M29)
 * 전체 테스트가 통과했다 — ensureSafetyBackupDir 단위 테스트만 있고 기동 경로는 한 번도 실행되지 않았다.
 *
 * 검증: 격리 프로젝트 사본을 child 로 실제 기동해, 없는 ZIME_SAFETY_BACKUP_DIR 이 기동 중에 0700 으로 만들어지고
 * 준비 로그가 남는지 본다. 네트워크는 테스트가 띄운 로컬 서버만 쓴다.
 *   - API: listen 로그가 나오면(N2 준비 뒤) 디렉터리를 확인한다.
 *   - 데몬: Node 22 에서는 Qdrant JS 클라이언트 호출이 undici dispatcher 불일치로 실패하므로(NODE22 항목) 클라이언트는
 *     preload 스텁으로, `/healthz`(전역 fetch) 는 테스트가 띄운 가짜 HTTP 서버로 답한다. 스케줄러는 --no-* 로 끈다.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { FIXTURES, findFreePort, makeIsolatedProject, spawnEntry } from "./helpers/entrypoint-process.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-boot-safety-dir-"));
const proj = makeIsolatedProject(tmpRoot);
/** child 공통 격리 환경 — 외부 서비스는 비활성 또는 닫힌 로컬 포트 */
const baseEnv = {
  HOME: path.join(tmpRoot, "home"),
  EMBEDDING_PROVIDER: "off",
  TYPESENSE_ENABLED: "false",
  JIRA_MEM_ENABLED: "false",
  VAULTWARDEN_ENABLED: "false",
  CACHE_ENABLED: "false",
  MINIO_ENDPOINT: "127.0.0.1",
  MINIO_PORT: "1",
  SQLCIPHER_DB_PATH: path.join(tmpRoot, "data", "secrets.db"),
};
/** 기동 완료 대기 상한 — tsx 첫 변환 포함 */
const BOOT_TIMEOUT_MS = 90_000;

after(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

test("API 서버 기동: 없는 안전백업 디렉터리를 listen 전에 0700 으로 준비한다 (RF18·M28)", async () => {
  const safetyDir = path.join(tmpRoot, "api", "container-safety-backups", "api");
  const port = await findFreePort();
  const api = spawnEntry(proj, ["src/api/server.ts"], {
    ...baseEnv,
    ZIME_API_KEY: "zmfix-boot-smoke-not-a-secret",
    ZIME_API_HOST: "127.0.0.1",
    ZIME_API_PORT: String(port),
    ZIME_SAFETY_BACKUP_DIR: safetyDir,
    QDRANT_URL: "http://127.0.0.1:1",
  });
  try {
    const ready = await api.waitForStderr(/zime-memory-api listening on/, BOOT_TIMEOUT_MS);
    assert.equal(ready, "matched", `API 가 기동되지 않았다\n${api.stderr().slice(-4_000)}`);
    assert.equal(statSync(safetyDir).mode & 0o777, 0o700, "기동 시 안전백업 디렉터리를 0700 으로 만들어야 한다");
    assert.match(api.stderr(), /\[api\] 안전백업 디렉터리: /);
  } finally {
    await api.stop();
  }
});

test("데몬 기동: 없는 안전백업 디렉터리를 0700 으로 준비한다 (RF18·M29)", async () => {
  const safetyDir = path.join(tmpRoot, "daemon", "safety-backups");
  // Qdrant /healthz 만 답하는 가짜 서버 (그 외 경로는 503)
  const healthz: Server = createServer((req, res) => {
    res.writeHead(req.url === "/healthz" ? 200 : 503, { "content-type": "text/plain" });
    res.end(req.url === "/healthz" ? "healthz check passed" : "unavailable");
  });
  await new Promise<void>((resolve) => healthz.listen(0, "127.0.0.1", resolve));
  const address = healthz.address();
  const qdrantUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const daemon = spawnEntry(
    proj,
    ["src/cli/main.ts", "daemon", "--no-backup", "--no-ttl", "--no-purge", "--no-cache"],
    { ...baseEnv, ZIME_SAFETY_BACKUP_DIR: safetyDir, QDRANT_URL: qdrantUrl },
    [FIXTURES.qdrantClientStub],
  );
  try {
    const ready = await daemon.waitForStderr(/\[DAEMON\] daemon started/, BOOT_TIMEOUT_MS);
    assert.equal(ready, "matched", `데몬이 기동되지 않았다\n${daemon.stderr().slice(-4_000)}`);
    assert.equal(statSync(safetyDir).mode & 0o777, 0o700, "기동 시 안전백업 디렉터리를 0700 으로 만들어야 한다");
    assert.match(daemon.stderr(), /\[DAEMON\] 안전백업 디렉터리: /);
  } finally {
    await daemon.stop();
    await new Promise<void>((resolve) => healthz.close(() => resolve()));
  }
});
