import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { runProcessWithHardTimeout } from "../src/services/autoBackupRunner.js";

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("hard timeout은 멈춘 child process를 종료하고 2초 안에 반환한다", async () => {
  const startedAt = Date.now();

  await assert.rejects(
    runProcessWithHardTimeout({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 150,
      label: "hang-test",
    }),
    /hang-test hard timeout 150ms/,
  );

  assert.ok(Date.now() - startedAt < 2_000, "timeout 후 child 종료 대기가 무한정 남으면 안 됨");
});

test("정상 child process의 stdout과 종료 코드를 반환한다", async () => {
  const result = await runProcessWithHardTimeout({
    command: process.execPath,
    args: ["-e", "console.log('backup-ok')"],
    timeoutMs: 2_000,
    label: "success-test",
  });

  assert.equal(result.code, 0);
  assert.match(result.stdout, /backup-ok/);
});

test("명시적으로 허용한 non-zero 종료 코드를 결과로 반환한다", async () => {
  const result = await runProcessWithHardTimeout({
    command: process.execPath,
    args: ["-e", "process.exit(7)"],
    timeoutMs: 2_000,
    label: "accepted-exit-test",
    acceptedExitCodes: [7],
  });

  assert.equal(result.code, 7);
});

test(
  "process group hard timeout은 worker의 descendant도 함께 종료한다",
  { skip: process.platform === "win32" },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "zime-process-group-"));
    const pidFile = path.join(dir, "grandchild.pid");
    let grandchildPid: number | undefined;

    try {
      await assert.rejects(
        runProcessWithHardTimeout({
          command: "/bin/sh",
          args: [
            "-c",
            'sleep 30 & grandchild_pid=$!; printf "%s" "$grandchild_pid" > "$GRANDCHILD_PID_FILE"; wait',
          ],
          env: { ...process.env, GRANDCHILD_PID_FILE: pidFile },
          timeoutMs: 250,
          label: "process-group-test",
          killProcessGroup: true,
        }),
        /process-group-test hard timeout 250ms/,
      );

      grandchildPid = Number(await readFile(pidFile, "utf-8"));
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);

      for (let attempt = 0; attempt < 20 && isProcessAlive(grandchildPid); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(isProcessAlive(grandchildPid), false, "descendant process가 남으면 안 됨");
    } finally {
      if (grandchildPid && isProcessAlive(grandchildPid)) {
        process.kill(grandchildPid, "SIGKILL");
      }
      await rm(dir, { recursive: true, force: true });
    }
  },
);
