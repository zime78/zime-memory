import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export interface ProcessRunOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  label: string;
  /** 0 이외에 정상 결과로 허용할 종료 코드. */
  acceptedExitCodes?: number[];
  /** true면 독립 process group으로 실행하고 timeout 시 모든 descendant를 함께 종료한다. */
  killProcessGroup?: boolean;
  onSpawn?: (pid: number) => void;
  onClose?: (pid: number) => void;
}

export interface ProcessRunResult {
  pid: number;
  code: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURE_BYTES = 1_048_576;

function appendCapped(current: string, chunk: Buffer | string): string {
  if (Buffer.byteLength(current) >= MAX_CAPTURE_BYTES) return current;
  const next = current + chunk.toString();
  if (Buffer.byteLength(next) <= MAX_CAPTURE_BYTES) return next;
  return Buffer.from(next).subarray(0, MAX_CAPTURE_BYTES).toString("utf-8");
}

/**
 * 외부 작업을 child process로 격리하고 hard timeout 시 SIGKILL 후 즉시 반환한다.
 * daemon의 libuv filesystem worker가 외장 디스크 I/O에 점유되지 않도록 하는 Bulkhead다.
 */
export function runProcessWithHardTimeout(
  options: ProcessRunOptions,
): Promise<ProcessRunResult> {
  return new Promise((resolve, reject) => {
    const useProcessGroup = options.killProcessGroup === true && process.platform !== "win32";
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pid = child.pid ?? -1;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let closeNotified = false;
    if (pid > 0) options.onSpawn?.(pid);

    const notifyClose = () => {
      if (closeNotified || pid <= 0) return;
      closeNotified = true;
      options.onClose?.(pid);
    };

    child.stdout?.on("data", (chunk) => {
      stdout = appendCapped(stdout, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr = appendCapped(stderr, chunk);
    });

    const killTimedOutProcess = () => {
      if (useProcessGroup && pid > 0) {
        try {
          process.kill(-pid, "SIGKILL");
          return;
        } catch {
          // process group이 이미 종료된 경우 direct child kill로 폴백한다.
        }
      }
      child.kill("SIGKILL");
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTimedOutProcess();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      reject(new Error(`${options.label} hard timeout ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    child.once("error", (err) => {
      notifyClose();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.once("close", (code, signal) => {
      notifyClose();
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (
        code !== null &&
        (code === 0 || options.acceptedExitCodes?.includes(code) === true)
      ) {
        resolve({ pid, code, signal, stdout, stderr });
        return;
      }
      const detail = (stderr.trim() || stdout.trim()).slice(-8_192);
      reject(
        new Error(
          `${options.label} failed (pid=${pid}, code=${code}, signal=${signal ?? "none"}): ${detail}`,
        ),
      );
    });
  });
}

export type AutoBackupReason = "auto-startup" | "auto-scheduled";

let autoBackupActivePid: number | null = null;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * 통합 백업 전체를 별도 Node process에서 실행한다.
 * child 내부 파일 I/O가 지연돼도 daemon heartbeat의 libuv worker와 이벤트 루프는 격리된다.
 */
export async function runAutoBackupProcess(
  reason: AutoBackupReason,
  timeoutMs: number,
): Promise<ProcessRunResult> {
  if (autoBackupActivePid !== null) {
    if (isProcessAlive(autoBackupActivePid)) {
      throw new Error(`auto backup child is already active (pid=${autoBackupActivePid})`);
    }
    autoBackupActivePid = null;
  }

  const workerPath = fileURLToPath(new URL("../cli/autoBackupWorker.js", import.meta.url));
  const command =
    process.platform === "darwin" ? "/usr/bin/caffeinate" : process.execPath;
  const args =
    process.platform === "darwin"
      ? ["-m", process.execPath, workerPath, reason]
      : [workerPath, reason];
  return runProcessWithHardTimeout({
    // macOS에서는 worker 수명 동안 disk-idle sleep을 막아 외장 백업 볼륨의 재절전을 방지한다.
    command,
    args,
    timeoutMs,
    label: `${reason} child`,
    killProcessGroup: true,
    onSpawn: (pid) => {
      autoBackupActivePid = pid;
    },
    onClose: (pid) => {
      if (autoBackupActivePid === pid) autoBackupActivePid = null;
    },
  });
}
