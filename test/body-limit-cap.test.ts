/**
 * ZIME_API_BODY_LIMIT_BYTES 상한 캡(512MiB) 경계 테스트 (코드 리뷰 후속 작업 2).
 *
 * config.ts 는 process.env 를 모듈 로드 시점(top-level)에 zod parse 하는 싱글턴이라,
 * 이 프로세스 안에서 값을 바꿔가며 재테스트할 수 없다 — 이미 import 된 config 는 고정된다.
 * remote-filepath.test.ts 의 subprocess 패턴을 재사용해, 별도 node 프로세스에서
 * config.ts 를 import 시키고 zod parse 성공/실패(exit code)로 경계를 검증한다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import path from "node:path";

/** 지정한 ZIME_API_BODY_LIMIT_BYTES 값으로 별도 프로세스에서 config.ts 를 import 시도한다. */
async function importConfigWithBodyLimit(
  bodyLimitBytes: string,
): Promise<{ code: number | null; stderr: string }> {
  const configUrl = pathToFileURL(path.resolve("src/config.ts")).href;
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx/esm",
        "-e",
        `import(${JSON.stringify(configUrl)}).then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); })`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, ZIME_API_BODY_LIMIT_BYTES: bodyLimitBytes },
      },
    );
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

test("ZIME_API_BODY_LIMIT_BYTES = 512MiB(경계값)는 허용된다", async () => {
  const { code, stderr } = await importConfigWithBodyLimit(String(512 * 1024 * 1024));
  assert.equal(code, 0, `예상치 못한 실패: ${stderr}`);
});

test("ZIME_API_BODY_LIMIT_BYTES = 512MiB+1(캡 초과)은 config 로드 단계에서 부팅 실패한다", async () => {
  const { code, stderr } = await importConfigWithBodyLimit(String(512 * 1024 * 1024 + 1));
  assert.notEqual(code, 0);
  assert.match(stderr, /ZodError|too_big|ZIME_API_BODY_LIMIT_BYTES/);
});
