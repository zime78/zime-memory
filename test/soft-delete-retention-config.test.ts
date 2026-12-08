/**
 * C18 — soft-delete 자동 영구삭제 보존 기간 (사용자 결정: 기본 = 자동 purge 없음, 잘못된 값 거부)
 *
 * 결함: SOFT_DELETE_RETENTION_DAYS 미설정 시 기본 30일로 soft-delete 항목을 영구 삭제했고,
 * `z.coerce.number()` 라 빈 문자열은 0(= 즉시 전부 purge), "abc" 는 NaN 으로 조용히 통과했다.
 * purge 함수의 `retentionDays = 30` 기본 인자도 같은 위험을 품고 있었다.
 *
 * 검증:
 *   - config: 미설정 → undefined(자동 purge 없음), 양의 정수 → 그 값, 빈 값·0·음수·소수·문자·공백 섞임 → 로드 실패(fail-closed)
 *   - purge 함수: 양의 정수가 아닌 보존 기간은 DB 를 건드리기 전에 거부
 *
 * config 는 import 시점에 process.env 를 읽으므로 값마다 별도 자식 프로세스에서 로드한다
 * (src/config.ts 는 .env 를 읽지 않는다 — dotenv 는 src/env.ts 전용).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const CONFIG_URL = new URL("../src/config.ts", import.meta.url).href;

/**
 * 자식 프로세스에서 config 를 로드해 softDeleteRetentionDays 를 읽는다.
 *
 * @param value - SOFT_DELETE_RETENTION_DAYS 값 (undefined 면 변수를 지운다)
 */
function loadRetention(value: string | undefined): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SOFT_DELETE_RETENTION_DAYS;
  if (value !== undefined) env.SOFT_DELETE_RETENTION_DAYS = value;
  const script =
    `const { config } = await import(${JSON.stringify(CONFIG_URL)});` +
    "process.stdout.write(JSON.stringify({ days: config.backup.softDeleteRetentionDays ?? null }));";
  const r = spawnSync(process.execPath, ["--import", "tsx/esm", "--input-type=module", "-e", script], {
    cwd: path.resolve("."),
    env,
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("SOFT_DELETE_RETENTION_DAYS 미설정 → 자동 purge 없음(undefined)", () => {
  const r = loadRetention(undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { days: null });
});

test("SOFT_DELETE_RETENTION_DAYS 양의 정수 → 그 값", () => {
  for (const [raw, expected] of [["30", 30], ["365000", 365000], ["1", 1]] as const) {
    const r = loadRetention(raw);
    assert.equal(r.status, 0, `${raw}: ${r.stderr}`);
    assert.deepEqual(JSON.parse(r.stdout), { days: expected });
  }
});

test("SOFT_DELETE_RETENTION_DAYS 빈 값·0·음수·소수·문자·공백 → 설정 로드 실패(fail-closed)", () => {
  for (const raw of ["", "0", "-5", "1.5", "abc", " 30", "30d", "1e3"]) {
    const r = loadRetention(raw);
    assert.notEqual(r.status, 0, `잘못된 값 ${JSON.stringify(raw)} 은 부팅을 막아야 한다`);
    assert.match(r.stderr, /SOFT_DELETE_RETENTION_DAYS/, `오류가 변수 이름을 알려야 한다: ${JSON.stringify(raw)}`);
    // 전환 기간 안내(RF2·RF7): 줄을 지우라고 하면 이전 빌드로 롤백할 때 30일 자동 영구삭제가 된다 — 365000 유지를 안내한다
    assert.doesNotMatch(r.stderr, /지우세요/, `오류가 변수 삭제를 권하면 안 된다: ${JSON.stringify(raw)}`);
    assert.match(r.stderr, /전환 기간에는 365000 유지/, `오류가 전환 안전값을 안내해야 한다: ${JSON.stringify(raw)}`);
  }
});

test("purge 함수: 양의 정수가 아닌 보존 기간은 DB 접근 전에 거부한다", async () => {
  // 가드가 없던 옛 코드가 실제 로컬 Qdrant(6333)의 휴지통을 비우지 않도록 도달 불가 주소로 고정한다
  process.env.QDRANT_URL = "http://127.0.0.1:1";
  process.env.QDRANT_TIMEOUT_MS = "1000";
  process.env.SQLCIPHER_DB_PATH = path.join(tmpdir(), "zime-test-nonexistent-dir", "secrets.db");
  const { purgeExpiredDeletes } = await import("../src/services/sqlcipherService.js");
  const { purgeExpiredQdrantDeletes } = await import("../src/services/qdrantService.js");
  for (const bad of [0, -1, 1.5, Number.NaN, undefined as unknown as number]) {
    assert.throws(() => purgeExpiredDeletes(bad), /보존 기간/, `SQLCipher purge: ${String(bad)}`);
    await assert.rejects(purgeExpiredQdrantDeletes(bad), /보존 기간/, `Qdrant purge: ${String(bad)}`);
  }
});
