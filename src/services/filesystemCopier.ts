import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runProcessWithHardTimeout } from "./autoBackupRunner.js";

export interface ProcessCopyOptions {
  sourcePath: string;
  destinationPath: string;
  timeoutMs: number;
  mode?: number;
  /**
   * 기대 크기(bytes). 주면 partial 파일 크기를 rename 전에 대조해, 다르면 목적지를 만들거나 덮어쓰지 않고
   * partial 을 지운 뒤 실패한다 (RF13 — 잘린 사본이 정상 이름으로 남아 restore 후보·prune 개수에 섞이지 않게).
   */
  expectedBytes?: number;
}

export interface ProcessCopyResult {
  destinationPath: string;
  bytes: number;
}

const DESTINATION_PROBE_ATTEMPTS = 2;
const DESTINATION_PROBE_TIMEOUT_MS = 10_000;
const VOLUME_WAKE_ATTEMPTS = 18;
const VOLUME_WAKE_TIMEOUT_MS = 20_000;
const VOLUME_WAKE_RETRY_DELAY_MS = 5_000;

function validatePath(value: string, label: string): void {
  if (!path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`${label} must be an absolute path without NUL bytes`);
  }
}

async function removeWithProcess(
  targetPath: string,
  timeoutMs: number = DESTINATION_PROBE_TIMEOUT_MS,
): Promise<void> {
  try {
    await runProcessWithHardTimeout({
      command: "/bin/rm",
      args: ["-f", targetPath],
      timeoutMs,
      label: "backup partial cleanup",
    });
  } catch {
    // best-effort cleanup: 원래 실패 원인을 보존한다.
  }
}

function delay(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}

async function probeWritableDirectory(
  destinationDir: string,
  operationTimeoutMs: number,
  attempts: number,
  maxProbeTimeoutMs: number,
  retryDelayMs: number,
): Promise<void> {
  validatePath(destinationDir, "destinationDir");
  const probePath = path.join(
    destinationDir,
    `.zime-write-probe-${process.pid}-${randomUUID()}`,
  );
  const probeTimeoutMs = Math.max(
    1_000,
    Math.min(operationTimeoutMs, maxProbeTimeoutMs),
  );
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await runProcessWithHardTimeout({
        command: "/bin/mkdir",
        args: ["-p", destinationDir],
        timeoutMs: probeTimeoutMs,
        label: `backup destination mkdir ${attempt}/${attempts}`,
      });
      await runProcessWithHardTimeout({
        command: "/usr/bin/touch",
        args: [probePath],
        timeoutMs: probeTimeoutMs,
        label: `backup destination probe ${attempt}/${attempts}`,
      });
      await runProcessWithHardTimeout({
        command: "/bin/rm",
        args: ["-f", probePath],
        timeoutMs: probeTimeoutMs,
        label: `backup destination probe cleanup ${attempt}/${attempts}`,
      });
      return;
    } catch (err) {
      lastError = err;
      await removeWithProcess(probePath, Math.min(probeTimeoutMs, 1_000));
      if (attempt < attempts) await delay(retryDelayMs);
    }
  }

  throw new Error(
    `backup destination readiness failed after ${attempts} attempts: ${String(lastError)}`,
  );
}

/**
 * 외장 볼륨 전체 백업을 시작하기 전에 충분한 시간 동안 write probe를 재시도한다.
 * 한 번 성공한 뒤 개별 파일 복사는 짧은 probe로 mid-run 장애만 확인한다.
 */
export async function waitForWritableDirectoryWithProcess(
  destinationDir: string,
  operationTimeoutMs: number,
): Promise<void> {
  await probeWritableDirectory(
    destinationDir,
    operationTimeoutMs,
    VOLUME_WAKE_ATTEMPTS,
    VOLUME_WAKE_TIMEOUT_MS,
    VOLUME_WAKE_RETRY_DELAY_MS,
  );
}

/**
 * 절전 상태의 외장 디스크는 첫 openat가 장시간 멈출 수 있다.
 * 작은 probe 파일 생성/삭제를 짧은 timeout으로 재시도해 실제 대용량 복사 전에 볼륨을 깨운다.
 */
async function prepareDestinationDirectory(
  destinationPath: string,
  operationTimeoutMs: number,
): Promise<void> {
  const destinationDir = path.dirname(destinationPath);
  await probeWritableDirectory(
    destinationDir,
    operationTimeoutMs,
    DESTINATION_PROBE_ATTEMPTS,
    DESTINATION_PROBE_TIMEOUT_MS,
    500,
  );
}

/** 외장 볼륨 메타데이터 조회도 child process에서 timeout 가능하게 수행한다. */
export async function pathExistsWithProcess(
  targetPath: string,
  timeoutMs: number,
): Promise<boolean> {
  validatePath(targetPath, "targetPath");
  const result = await runProcessWithHardTimeout({
    command: "/bin/test",
    args: ["-e", targetPath],
    timeoutMs,
    label: "backup path existence check",
    acceptedExitCodes: [1],
  });
  return result.code === 0;
}

/** 디렉토리의 바로 아래 일반 파일만 NUL 구분으로 조회한다. */
export async function listFilesWithProcess(
  directoryPath: string,
  timeoutMs: number,
): Promise<string[]> {
  validatePath(directoryPath, "directoryPath");
  if (!(await pathExistsWithProcess(directoryPath, timeoutMs))) return [];
  const result = await runProcessWithHardTimeout({
    command: "/usr/bin/find",
    args: [
      directoryPath,
      "-mindepth",
      "1",
      "-maxdepth",
      "1",
      "-type",
      "f",
      "-print0",
    ],
    timeoutMs,
    label: "backup directory listing",
  });
  return result.stdout.split("\0").filter(Boolean);
}

/** 파일 크기 조회를 Node libuv 대신 OS child process에서 수행한다. */
export async function fileSizeWithProcess(
  targetPath: string,
  timeoutMs: number,
): Promise<number> {
  validatePath(targetPath, "targetPath");
  const args =
    process.platform === "darwin"
      ? ["-f", "%z", targetPath]
      : ["-c", "%s", targetPath];
  const result = await runProcessWithHardTimeout({
    command: "/usr/bin/stat",
    args,
    timeoutMs,
    label: "backup file stat",
  });
  const bytes = Number(result.stdout.trim());
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`backup file stat returned invalid size: ${result.stdout.trim()}`);
  }
  return bytes;
}

/** 오래된 백업 삭제를 timeout 가능한 OS child process로 수행한다. */
export async function removeFileWithProcess(
  targetPath: string,
  timeoutMs: number,
): Promise<void> {
  validatePath(targetPath, "targetPath");
  await runProcessWithHardTimeout({
    command: "/bin/rm",
    args: ["-f", targetPath],
    timeoutMs,
    label: "backup file removal",
  });
}

/**
 * Node libuv filesystem worker 대신 OS child process로 파일을 복사한다.
 * 외장/네트워크 볼륨 open 지연이 daemon 또는 backup worker의 libuv pool을 점유하지 않게 한다.
 * options.expectedBytes 가 있으면 partial 크기를 rename 전에 대조한다 — 불일치 사본은 최종 이름에 한 번도 나타나지 않는다.
 */
export async function copyFileWithProcess(
  options: ProcessCopyOptions,
): Promise<ProcessCopyResult> {
  validatePath(options.sourcePath, "sourcePath");
  validatePath(options.destinationPath, "destinationPath");
  await prepareDestinationDirectory(options.destinationPath, options.timeoutMs);
  const partialPath = `${options.destinationPath}.partial-${process.pid}-${Date.now()}`;

  try {
    await runProcessWithHardTimeout({
      command: "/bin/cp",
      args: [options.sourcePath, partialPath],
      timeoutMs: options.timeoutMs,
      label: "backup file copy",
    });
    if (options.mode !== undefined) {
      await runProcessWithHardTimeout({
        command: "/bin/chmod",
        args: [options.mode.toString(8), partialPath],
        timeoutMs: 10_000,
        label: "backup file chmod",
      });
    }
    if (options.expectedBytes !== undefined) {
      const partialBytes = await fileSizeWithProcess(partialPath, options.timeoutMs);
      if (partialBytes !== options.expectedBytes) {
        throw new Error(
          `backup file size mismatch: expected ${options.expectedBytes} bytes, copied ${partialBytes} bytes (${options.destinationPath})`,
        );
      }
    }
    await runProcessWithHardTimeout({
      command: "/bin/mv",
      args: ["-f", partialPath, options.destinationPath],
      timeoutMs: 10_000,
      label: "backup file atomic move",
    });
    const bytes = await fileSizeWithProcess(options.destinationPath, options.timeoutMs);
    return { destinationPath: options.destinationPath, bytes };
  } catch (err) {
    await removeWithProcess(partialPath);
    throw err;
  }
}

/** Buffer는 내부 임시 파일에 쓴 뒤 동일 OS child copy 경로로 목적지에 반영한다. */
export async function copyBufferWithProcess(
  buffer: Buffer,
  options: Omit<ProcessCopyOptions, "sourcePath">,
): Promise<ProcessCopyResult> {
  const stagingPath = path.join(tmpdir(), `zime-memory-backup-${randomUUID()}.tmp`);
  await writeFile(stagingPath, buffer, { mode: 0o600 });
  try {
    return await copyFileWithProcess({ ...options, sourcePath: stagingPath });
  } finally {
    await unlink(stagingPath).catch(() => undefined);
  }
}
