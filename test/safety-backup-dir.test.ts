/**
 * N2 — 안전백업 디렉터리 기동 시 준비 회귀 테스트
 *
 * 결함: 컨테이너(API·worker)는 ZIME_SAFETY_BACKUP_DIR 가 비어 ~/.zime-memory/data/safety-backups(컨테이너 쓰기층)에
 * 시크릿 안전백업을 쌓았고, 쓰기 불가 경로여도 기동 시 아무 신호가 없었다.
 *
 * 검증: ensureSafetyBackupDir 는
 *   - 없는 경로를 mkdir -p 로 만들고 새 디렉터리 권한을 0700 으로 둔다 → true
 *   - 쓰기 불가(파일 아래 경로, 읽기 전용 디렉터리)면 throw 하지 않고 ERROR 로그를 남긴 뒤 false
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "zime-safety-dir-"));
process.env.ZIME_SAFETY_BACKUP_DIR = path.join(tmpRoot, "configured");

after(() => {
  try {
    chmodSync(path.join(tmpRoot, "readonly"), 0o700);
  } catch {
    /* 없으면 무시 */
  }
  rmSync(tmpRoot, { recursive: true, force: true });
});

/**
 * console.error 출력을 가로채 fn 실행 중 남은 로그를 돌려준다.
 *
 * @param fn - 실행할 비동기 함수
 */
async function captureErrors<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    return { result: await fn(), logs };
  } finally {
    console.error = original;
  }
}

test("ensureSafetyBackupDir: 설정 경로가 없으면 0700 으로 만들고 true (기본 인자 = config 경로)", async () => {
  const { ensureSafetyBackupDir } = await import("../src/services/safetyService.js");
  const configured = path.join(tmpRoot, "configured");
  assert.equal(await ensureSafetyBackupDir(), true);
  assert.equal(statSync(configured).isDirectory(), true);
  assert.equal(statSync(configured).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(configured), [], "쓰기 확인용 probe 파일을 남기면 안 된다");

  const nested = path.join(tmpRoot, "container-safety-backups", "api");
  assert.equal(await ensureSafetyBackupDir(nested), true);
  assert.equal(statSync(nested).mode & 0o777, 0o700);
});

test("ensureSafetyBackupDir: 쓰기 불가 경로면 ERROR 로그를 남기고 false (기동은 계속)", async () => {
  const { ensureSafetyBackupDir } = await import("../src/services/safetyService.js");
  const plainFile = path.join(tmpRoot, "not-a-dir");
  writeFileSync(plainFile, "x");
  const underFile = await captureErrors(() => ensureSafetyBackupDir(path.join(plainFile, "sub")));
  assert.equal(underFile.result, false);
  assert.ok(underFile.logs.some((l) => l.includes("[ERROR]") && l.includes("안전백업")), underFile.logs.join("\n"));

  const readonlyDir = path.join(tmpRoot, "readonly");
  mkdirSync(readonlyDir, { mode: 0o700 });
  chmodSync(readonlyDir, 0o500);
  const readonly = await captureErrors(() => ensureSafetyBackupDir(readonlyDir));
  assert.equal(readonly.result, false, "기존 디렉터리라도 쓸 수 없으면 false");
  assert.ok(readonly.logs.some((l) => l.includes("[ERROR]")), readonly.logs.join("\n"));
});
