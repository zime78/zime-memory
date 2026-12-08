/**
 * 엔트리포인트(API 서버·데몬·자동 백업 worker)를 격리된 child process 로 띄우는 테스트 도우미.
 *
 * - 격리: `src/`·`package.json`·`tsconfig.json` 을 임시 프로젝트로 복사하고 `node_modules` 는 심볼릭 링크로 잇는다.
 *   엔트리포인트의 `env.ts` 는 자기 위치 기준 `.env` 를 읽으므로, 개발 체크아웃에서 실행해도 실제 `.env`(운영 키·경로)가
 *   child 에 섞이지 않는다(scripts/ssh-backup.sh 테스트와 같은 격리 방식).
 * - 환경: 부모 env 를 상속하지 않는다 — PATH·TMPDIR 와 호출자가 준 값만 넘긴다(ZIME_*·QDRANT_* 등 셸 변수 유입 차단).
 * - 대기: 준비 로그 라인은 stderr 'data' 이벤트, 종료는 'close' 이벤트로 기다리고, 무한 대기만 데드라인 타이머로 막는다.
 *   슬립·폴링 루프는 쓰지 않는다 (dev-advisor patterns/anti-patterns.md#22, reliability.md#4-timeout).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, symlinkSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** cli 루트 (test/helpers/ 의 두 단계 위) */
export const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** 테스트 전용 preload 픽스처 경로 */
export const FIXTURES = {
  qdrantClientStub: path.join(CLI_ROOT, "test", "fixtures", "qdrant-client-stub.mjs"),
  failSqlcipherIntegrity: path.join(CLI_ROOT, "test", "fixtures", "fail-sqlcipher-integrity.mjs"),
} as const;

/**
 * 엔트리포인트를 실행할 임시 프로젝트 사본을 만든다.
 *
 * @param root - 임시 루트 디렉터리 (호출자가 정리)
 * @returns 프로젝트 디렉터리 절대경로
 */
export function makeIsolatedProject(root: string): string {
  const proj = path.join(root, "proj");
  mkdirSync(proj, { recursive: true });
  cpSync(path.join(CLI_ROOT, "src"), path.join(proj, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    cpSync(path.join(CLI_ROOT, file), path.join(proj, file));
  }
  symlinkSync(path.join(CLI_ROOT, "node_modules"), path.join(proj, "node_modules"));
  return proj;
}

/** 실행 중인 엔트리포인트 child 핸들 */
export interface EntryProcess {
  child: ChildProcess;
  /** 지금까지 받은 stdout */
  stdout(): string;
  /** 지금까지 받은 stderr (로거 출력) */
  stderr(): string;
  /**
   * stderr 누적 출력이 pattern 에 맞을 때까지 기다린다.
   *
   * @returns "matched" | 먼저 끝나면 "exited" | 데드라인이면 "timeout"
   */
  waitForStderr(pattern: RegExp, timeoutMs: number): Promise<"matched" | "exited" | "timeout">;
  /** 프로세스가 끝나고 stdio 가 닫힐 때까지 기다린다 (데드라인이면 reject) */
  waitClose(timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** SIGTERM 후 종료를 기다리고, 데드라인 안에 안 끝나면 SIGKILL 한다 */
  stop(): Promise<void>;
}

/**
 * tsx 로더와 선택 preload 를 붙여 격리 프로젝트의 엔트리포인트를 띄운다.
 *
 * @param proj - makeIsolatedProject 결과
 * @param args - 엔트리 스크립트(프로젝트 기준 상대경로)와 인자
 * @param env - child 에 줄 환경변수 (HOME 포함 — 부모 env 는 상속하지 않는다)
 * @param preloads - `--import` 로 먼저 로드할 픽스처 절대경로 목록
 */
export function spawnEntry(
  proj: string,
  args: string[],
  env: Record<string, string>,
  preloads: string[] = [],
): EntryProcess {
  const child = spawn(
    process.execPath,
    ["--import", "tsx/esm", ...preloads.flatMap((p) => ["--import", pathToFileURL(p).href]), ...args],
    {
      cwd: proj,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TMPDIR: tmpdir(), ...env },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let out = "";
  let err = "";
  let closed: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    out += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    err += chunk;
  });
  child.once("close", (code, signal) => {
    closed = { code, signal };
  });

  /** close 이벤트 또는 데드라인 중 먼저 오는 쪽으로 끝나는 대기 */
  const waitClose = (timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> =>
    new Promise((resolve, reject) => {
      if (closed) {
        resolve(closed);
        return;
      }
      const timer = setTimeout(() => {
        child.off("close", onClose);
        reject(new Error(`child 가 ${timeoutMs}ms 안에 끝나지 않았습니다\n${err.slice(-4_000)}`));
      }, timeoutMs);
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        clearTimeout(timer);
        resolve({ code, signal });
      };
      child.once("close", onClose);
    });

  return {
    child,
    stdout: () => out,
    stderr: () => err,
    waitForStderr: (pattern, timeoutMs) =>
      new Promise((resolve) => {
        if (pattern.test(err)) {
          resolve("matched");
          return;
        }
        if (closed) {
          resolve("exited");
          return;
        }
        const finish = (result: "matched" | "exited" | "timeout"): void => {
          clearTimeout(timer);
          child.stderr?.off("data", onData);
          child.off("close", onClose);
          resolve(result);
        };
        // 누적 리스너(위)가 먼저 등록돼 있어 이 콜백 시점의 err 에는 이번 chunk 가 포함돼 있다
        const onData = (): void => {
          if (pattern.test(err)) finish("matched");
        };
        const onClose = (): void => finish(pattern.test(err) ? "matched" : "exited");
        const timer = setTimeout(() => finish("timeout"), timeoutMs);
        child.stderr?.on("data", onData);
        child.once("close", onClose);
      }),
    waitClose,
    stop: async () => {
      if (closed) return;
      child.kill("SIGTERM");
      try {
        await waitClose(15_000);
      } catch {
        child.kill("SIGKILL");
        await waitClose(5_000).catch(() => undefined);
      }
    },
  };
}

/**
 * 지금 비어 있는 로컬 TCP 포트 하나를 얻는다 (ZIME_API_PORT 는 0 을 허용하지 않는다).
 *
 * @returns 127.0.0.1 에서 잠깐 bind 했다가 닫은 포트 번호
 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error("빈 포트를 얻지 못했습니다"))));
    });
  });
}
