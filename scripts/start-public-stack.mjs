#!/usr/bin/env node

import { spawn } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const APP_DIR = "/app";
const QDRANT_DIR = "/qdrant";
const QDRANT_READY_URL = "http://127.0.0.1:6333/readyz";
const API_READY_URL = "http://127.0.0.1:7330/health";
const STARTUP_TIMEOUT_MS = 225_000;
const POLL_INTERVAL_MS = 250;
const HTTP_PROBE_TIMEOUT_MS = 1_500;

// Keep the ordered graceful-stop budget below Docker's 60s stop grace period.
const API_STOP_TIMEOUT_MS = 10_500;
const WORKER_STOP_TIMEOUT_MS = 31_000;
const QDRANT_STOP_TIMEOUT_MS = 12_000;
const FORCE_STOP_SETTLE_MS = 250;

const children = [];
const startupAbort = new AbortController();
let shutdownPromise = null;

function describeExit({ code, signal, error }) {
  if (error) return error.message;
  if (signal) return `signal ${signal}`;
  return `exit code ${code}`;
}

function spawnChild(name, command, args, options) {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: "inherit",
  });

  const managed = {
    name,
    child,
    outcome: null,
    exit: null,
  };

  managed.exit = new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      managed.outcome = outcome;
      resolve(outcome);
    };

    child.once("error", (error) => finish({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => finish({ code, signal, error: null }));
  });

  children.push(managed);
  managed.exit.then((outcome) => {
    if (shutdownPromise) return;
    console.error(`[public-stack] ${name} 비정상 종료: ${describeExit(outcome)}`);
    void beginShutdown(1, `${name} 비정상 종료`);
  });

  return managed;
}

function signalProcessGroup(managed, signal) {
  const pid = managed.child.pid;
  if (!pid) return;

  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error?.code !== "ESRCH") {
      console.error(
        `[public-stack] ${managed.name} 프로세스 그룹에 ${signal} 전달 실패:`,
        error,
      );
    }

    try {
      managed.child.kill(signal);
    } catch (childError) {
      if (childError?.code !== "ESRCH") {
        console.error(
          `[public-stack] ${managed.name} 프로세스에 ${signal} 전달 실패:`,
          childError,
        );
      }
    }
  }
}

function isProcessGroupAlive(managed) {
  const pid = managed.child.pid;
  if (!pid) return false;

  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function waitForProcessGroupExit(managed, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (isProcessGroupAlive(managed) && Date.now() < deadline) {
    await delay(Math.min(50, deadline - Date.now()));
  }
  return !isProcessGroupAlive(managed);
}

async function stopChild(managed, timeoutMs, signal) {
  if (!managed) return true;

  if (isProcessGroupAlive(managed)) {
    console.log(`[public-stack] ${managed.name} 종료 요청 (${signal})`);
    signalProcessGroup(managed, signal);
    if (!await waitForProcessGroupExit(managed, timeoutMs)) {
      console.error(
        `[public-stack] ${managed.name}가 ${timeoutMs}ms 안에 종료되지 않아 SIGKILL을 보냅니다.`,
      );
      signalProcessGroup(managed, "SIGKILL");
      await waitForProcessGroupExit(managed, FORCE_STOP_SETTLE_MS);
      return false;
    }
  }

  const outcome = await managed.exit;
  const clean = outcome.code === 0 || outcome.signal === signal;
  if (!clean) console.error(`[public-stack] ${managed.name} 종료 실패: ${describeExit(outcome)}`);
  return clean;
}

function childNamed(name) {
  return children.find((child) => child.name === name);
}

function beginShutdown(exitCode, reason, signal = "SIGTERM") {
  if (shutdownPromise) return shutdownPromise;

  console.log(`[public-stack] 스택 종료 시작: ${reason}`);
  startupAbort.abort(new Error(reason));

  shutdownPromise = (async () => {
    const apiStopped = await stopChild(childNamed("api"), API_STOP_TIMEOUT_MS, signal);
    const workerStopped = await stopChild(childNamed("worker"), WORKER_STOP_TIMEOUT_MS, signal);
    const qdrantStopped = await stopChild(childNamed("qdrant"), QDRANT_STOP_TIMEOUT_MS, signal);
    process.exitCode = exitCode || (apiStopped && workerStopped && qdrantStopped ? 0 : 1);
  })();

  return shutdownPromise;
}

async function probeHttp(url, remainingMs, headers) {
  const signal = AbortSignal.any([
    startupAbort.signal,
    AbortSignal.timeout(Math.max(1, Math.min(HTTP_PROBE_TIMEOUT_MS, remainingMs))),
  ]);
  const response = await fetch(url, { signal, headers });
  await response.body?.cancel();
  return response.ok;
}

async function probeHeartbeat(heartbeatPath, workerPid, workerStartedAt) {
  const [metadata, contents] = await Promise.all([
    stat(heartbeatPath),
    readFile(heartbeatPath, "utf8"),
  ]);
  const heartbeat = JSON.parse(contents);

  return (
    metadata.isFile() &&
    metadata.mtimeMs >= workerStartedAt - 1_000 &&
    heartbeat.pid === workerPid &&
    Number.isFinite(heartbeat.ts) &&
    heartbeat.ts >= workerStartedAt
  );
}

async function waitUntilReady(label, managed, deadline, probe) {
  let lastProbeError;
  while (Date.now() < deadline) {
    if (managed.outcome) {
      throw new Error(
        `${label} 준비 전 ${managed.name} 종료: ${describeExit(managed.outcome)}`,
      );
    }
    if (startupAbort.signal.aborted) throw startupAbort.signal.reason;

    try {
      const remainingMs = deadline - Date.now();
      if (await probe(remainingMs) && Date.now() <= deadline) {
        console.log(`[public-stack] ${label} 준비 완료`);
        return;
      }
    } catch (error) {
      if (startupAbort.signal.aborted) throw startupAbort.signal.reason;
      if (error?.code === "EACCES" || error?.code === "EPERM") throw error;
      lastProbeError = error;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await delay(Math.min(POLL_INTERVAL_MS, remainingMs), undefined, {
        signal: startupAbort.signal,
      });
    }
  }

  throw new Error(`${label} 준비 시간 ${STARTUP_TIMEOUT_MS}ms 초과`, { cause: lastProbeError });
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} 환경변수가 필요합니다.`);
  return value;
}

function ensureStartupActive() {
  startupAbort.signal.throwIfAborted();
}

async function main() {
  ensureStartupActive();
  const jobQueueDir = requiredEnv("ZIME_JOB_QUEUE_DIR");
  const apiKey = requiredEnv("ZIME_API_KEY");
  const heartbeatPath = path.join(jobQueueDir, "heartbeat.json");
  const startupDeadline = Date.now() + STARTUP_TIMEOUT_MS;
  const stackEnv = {
    ...process.env,
    QDRANT_URL: "http://127.0.0.1:6333",
    QDRANT__SERVICE__HOST: "127.0.0.1",
  };

  const qdrant = spawnChild("qdrant", "/qdrant/qdrant", [], {
    cwd: QDRANT_DIR,
    env: stackEnv,
  });
  await waitUntilReady("Qdrant", qdrant, startupDeadline, (remainingMs) => probeHttp(QDRANT_READY_URL, remainingMs));

  // A persisted heartbeat must never make a new worker look ready.
  await rm(heartbeatPath, { force: true });
  ensureStartupActive();
  const workerStartedAt = Date.now();
  const worker = spawnChild("worker", "sh", ["scripts/start-public-worker.sh"], {
    cwd: APP_DIR,
    env: {
      ...stackEnv,
      ZIME_DAEMON_DISABLED: "false",
      ZIME_SAFETY_BACKUP_DIR: "/app/data/safety-worker",
    },
  });
  await waitUntilReady("worker heartbeat", worker, startupDeadline, () =>
    probeHeartbeat(heartbeatPath, worker.child.pid, workerStartedAt),
  );

  ensureStartupActive();
  const api = spawnChild("api", "node", ["dist/api/server.js"], {
    cwd: APP_DIR,
    env: {
      ...stackEnv,
      ZIME_DAEMON_DISABLED: "true",
      ZIME_SAFETY_BACKUP_DIR: "/app/data/safety-api",
    },
  });
  await waitUntilReady("API", api, startupDeadline, (remainingMs) =>
    probeHttp(API_READY_URL, remainingMs, { Authorization: `Bearer ${apiKey}` }),
  );

  await Promise.race(children.map((child) => child.exit));
  if (shutdownPromise) await shutdownPromise;
}

process.once("SIGTERM", () => {
  void beginShutdown(0, "SIGTERM 수신", "SIGTERM");
});
process.once("SIGINT", () => {
  void beginShutdown(0, "SIGINT 수신", "SIGINT");
});

main().catch(async (error) => {
  if (!shutdownPromise) {
    console.error("[public-stack] 시작 실패:", error);
    await beginShutdown(1, "시작 실패");
    return;
  }
  await shutdownPromise;
});
