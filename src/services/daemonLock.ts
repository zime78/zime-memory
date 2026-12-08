/**
 * daemon 단일 인스턴스 잠금 (Phase 4 — double-trigger 방어)
 *
 * launchd / cron / 수동 실행이 겹쳐 daemon 이 동시에 두 개 이상 떠 큐 worker race
 * 가 발생하는 것을 막기 위해, `~/.zime-memory/daemon.lock` 파일을 atomic create 한다.
 *
 * 잠금 파일 포맷:
 *   { "pid": <number>, "ts": "<ISO timestamp>" }
 *
 * 정책:
 * - lock 파일이 없으면 `flag: "wx"` (atomic create, 이미 존재 시 EEXIST) 로 작성한다.
 * - lock 파일이 있으면:
 *   - 보유자 PID 가 살아있는지 `process.kill(pid, 0)` 로 확인 (ESRCH → 죽음).
 *   - PID 가 죽었고 mtime 이 stale 임계값보다 오래되면 stale 로 판단, 덮어쓰기.
 *   - PID 가 살아있으면 새 daemon 은 즉시 종료.
 * - shutdown 시 자기 자신이 잡은 lock 일 때만 unlink (다른 daemon 의 lock 을 지우지 않음).
 *
 * 별도 라이브러리 없이 Node fs 만으로 구현 — 시그널/launchd 신뢰 가능.
 */

import { existsSync, statSync } from "fs";
import { mkdir, readFile, writeFile, unlink } from "fs/promises";
import path from "path";
import { homedir } from "os";
import { config } from "../config.js";
import { warn, info } from "../utils/logger.js";

/** lock 파일 경로 (`~/.zime-memory/daemon.lock`) */
function getLockPath(): string {
  return path.join(homedir(), ".zime-memory", "daemon.lock");
}

/** lock 디렉토리 (`~/.zime-memory`) 보장 */
async function ensureLockDir(): Promise<void> {
  const dir = path.dirname(getLockPath());
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
}

/**
 * lock 파일에 적힌 메타데이터.
 *
 * 외부(stale 판정/디버깅) 에서 PID 와 ISO timestamp 를 확인할 때 사용.
 */
export interface LockFileContent {
  /** lock 보유 daemon 의 PID */
  pid: number;
  /** lock 작성 시각 (ISO 문자열) */
  ts: string;
}

/**
 * lock 파일을 읽어 JSON 으로 파싱한다 (시험/디버그용).
 *
 * 파일이 없거나 파싱 실패 시 null 을 반환한다.
 *
 * @returns `{ pid, ts }` 객체 또는 null
 */
export async function readLockFile(): Promise<LockFileContent | null> {
  const p = getLockPath();
  if (!existsSync(p)) return null;
  try {
    const raw = await readFile(p, "utf-8");
    const data = JSON.parse(raw) as Partial<LockFileContent>;
    if (typeof data.pid !== "number" || typeof data.ts !== "string") return null;
    return { pid: data.pid, ts: data.ts };
  } catch {
    return null;
  }
}

/**
 * `writeFile(..., flag: "wx")`가 파일을 생성한 직후 내용을 쓰는 짧은 구간에는
 * 다른 호출자가 빈/부분 JSON을 볼 수 있다. 이를 즉시 깨진 stale lock으로 지우면
 * 같은 프로세스 안의 동시 acquire에서도 두 번째 승자가 생길 수 있으므로 재확인한다.
 */
async function readLockFileAfterWriterSettles(): Promise<LockFileContent | null> {
  let current = await readLockFile();
  for (let attempt = 0; current === null && existsSync(getLockPath()) && attempt < 5; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    current = await readLockFile();
  }
  return current;
}

/**
 * 주어진 PID 의 프로세스가 살아있는지 확인한다.
 *
 * `process.kill(pid, 0)` 은 시그널을 보내지 않고 권한/존재 여부만 검사한다.
 * - 정상 호출 → 프로세스 존재.
 * - `ESRCH` 에러 → 프로세스가 더 이상 없음 (죽음).
 * - `EPERM` 에러 → 다른 사용자 소유지만 PID 자체는 존재 (살아있음으로 간주).
 *
 * @param pid 검사 대상 PID
 * @returns 살아있으면 true, 죽었으면 false
 */
function isProcessAlive(pid: number): boolean {
  if (pid <= 0 || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    return false;
  }
}

/** 모듈 스코프 — 자기 자신이 lock 을 잡았는지 추적 (release 시 안전 가드) */
let lockHeld = false;

/**
 * daemon lock 을 획득한다.
 *
 * @returns 성공 시 true. 다른 daemon 이 살아있어서 획득 실패 시 false.
 *          `runDaemon` 진입부에서 false 면 stderr 경고 후 `process.exit(0)` 으로
 *          launchd 의 즉시 재시작을 회피한다.
 */
export async function acquireDaemonLock(): Promise<boolean> {
  await ensureLockDir();
  const lockPath = getLockPath();
  const myPid = process.pid;
  const payload = JSON.stringify({ pid: myPid, ts: new Date().toISOString() });

  /* 기존 lock 점검 */
  if (existsSync(lockPath)) {
    const existing = await readLockFileAfterWriterSettles();
    let stale = false;
    if (existing === null) {
      /* 파싱 실패 — 파일이 깨졌거나 비어있음. stale 로 간주하고 덮어쓰기 */
      stale = true;
    } else {
      const alive = isProcessAlive(existing.pid);
      if (alive) {
        process.stderr.write(
          `[DAEMON] lock holder PID=${existing.pid} already running — exiting\n`
        );
        return false;
      }
      /* PID 가 죽음 — mtime 이 stale 임계값 초과면 덮어쓰기 */
      try {
        const st = statSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        if (ageMs >= config.asyncSync.lockStaleMs) {
          stale = true;
        } else {
          /* PID 죽었지만 stale 시간 미달 — 직전 daemon 의 비정상 종료 잔여 lock.
           * 이 경우도 안전상 stale 로 간주 (PID 살아있지 않으면 lock 의의가 없음). */
          stale = true;
        }
      } catch {
        stale = true;
      }
    }

    if (stale) {
      try {
        await unlink(lockPath);
      } catch {
        /* unlink 실패는 무시 — 아래 wx 시도가 다시 EEXIST 로 실패할 수 있음 */
      }
    }
  }

  /* atomic create */
  try {
    await writeFile(lockPath, payload, { encoding: "utf-8", flag: "wx" });
    lockHeld = true;
    info(`[DAEMON] lock acquired (PID=${myPid}, path=${lockPath})`);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      /* 경쟁 — 다른 daemon 이 직전에 잡았다 */
      const other = await readLockFile();
      const otherPid = other?.pid ?? "unknown";
      process.stderr.write(
        `[DAEMON] lock holder PID=${otherPid} already running — exiting\n`
      );
      return false;
    }
    /* 그 외 IO 오류 — 안전하게 시작 거부 */
    warn(
      `[DAEMON] lock 획득 실패 (${err instanceof Error ? err.message : String(err)})`
    );
    return false;
  }
}

/**
 * daemon lock 을 해제한다 (자기 자신이 잡은 경우에만 unlink).
 *
 * 다른 daemon 이 stale 우회로 잡은 lock 을 실수로 지우지 않기 위해 모듈 스코프
 * `lockHeld` 플래그로 가드한다. 정상/비정상 종료 모두에서 호출되어도 안전.
 */
export async function releaseDaemonLock(): Promise<void> {
  if (!lockHeld) return;
  const lockPath = getLockPath();
  try {
    /* 안전 가드 — 파일 내용의 PID 가 자기 자신인지 한 번 더 확인 */
    const current = await readLockFile();
    if (current && current.pid !== process.pid) {
      lockHeld = false;
      return;
    }
    if (existsSync(lockPath)) {
      await unlink(lockPath);
    }
  } catch {
    /* 무시 — 다음 daemon 이 stale 처리 */
  } finally {
    lockHeld = false;
  }
}

/**
 * 테스트 전용 — 모듈 스코프 lockHeld 플래그를 강제로 리셋한다.
 *
 * Production 코드에서는 호출하지 않는다.
 */
export function _resetForTest(): void {
  lockHeld = false;
}
