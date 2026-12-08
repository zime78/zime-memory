import { spawn } from "node:child_process";
import { rename, stat, unlink } from "node:fs/promises";

export interface SnapshotDownloadOptions {
  url: string;
  destinationPath: string;
  timeoutMs: number;
  headers?: Record<string, string>;
  curlPath?: string;
}

export interface SnapshotDownloadResult {
  destinationPath: string;
  bytes: number;
}

function removeIfPresent(path: string): Promise<void> {
  return unlink(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
}

/** curl child process로 snapshot을 partial 파일에 받은 뒤 최종 경로로 원자 전환한다. */
export async function downloadFileWithCurl(
  options: SnapshotDownloadOptions,
): Promise<SnapshotDownloadResult> {
  const partialPath = `${options.destinationPath}.partial-${process.pid}-${Date.now()}`;
  const headerEntries = Object.entries(options.headers ?? {});
  const args = [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    "--connect-timeout",
    Math.max(1, Math.ceil(options.timeoutMs / 4_000)).toString(),
    "--max-time",
    Math.max(1, Math.ceil((options.timeoutMs + 5_000) / 1_000)).toString(),
  ];
  if (headerEntries.length > 0) args.push("--header", "@-");
  args.push("--output", partialPath, options.url);

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(options.curlPath ?? "curl", args, {
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      let settled = false;
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 64 * 1024) stderr += chunk.toString();
      });
      child.stdin.end(
        headerEntries.map(([name, value]) => `${name}: ${value}\n`).join(""),
      );

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        child.stdin.destroy();
        child.stderr.destroy();
        child.once("close", () => {
          void removeIfPresent(partialPath);
        });
        child.unref();
        reject(new Error(`snapshot download hard timeout ${options.timeoutMs}ms`));
      }, options.timeoutMs);

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new Error(
            `curl snapshot download failed (code=${code}, signal=${signal ?? "none"}): ${stderr.trim()}`,
          ),
        );
      });
    });
    await rename(partialPath, options.destinationPath);
    const info = await stat(options.destinationPath);
    return { destinationPath: options.destinationPath, bytes: info.size };
  } catch (err) {
    await removeIfPresent(partialPath);
    throw err;
  }
}
