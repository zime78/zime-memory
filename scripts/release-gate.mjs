#!/usr/bin/env node
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(rootDir, "dist", "cli", "main.js");

const args = new Set(process.argv.slice(2));
const jsonOutput = args.has("--json");
const cliCommand = existsSync(cliPath) ? process.execPath : process.env.ZIME_MEMORY_CLI || "zime-memory";
const cliPrefixArgs = existsSync(cliPath) ? [cliPath] : [];
const allowInactiveWorker =
  args.has("--allow-inactive-worker") ||
  process.env.ZIME_RELEASE_REQUIRE_WORKER_ACTIVE === "false";

const maxQueueAgeMs = readNumberEnv("ZIME_RELEASE_MAX_QUEUE_AGE_MS", 10 * 60 * 1000);

function readNumberEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return parsed;
}

function parseTime(value) {
  if (!value || value === "-") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function ageMs(value) {
  const ms = parseTime(value);
  return ms === null ? null : Date.now() - ms;
}

async function runCli(commandArgs) {
  const { stdout } = await execFileAsync(cliCommand, [...cliPrefixArgs, ...commandArgs], {
    cwd: rootDir,
    env: process.env,
    maxBuffer: 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function addFailure(failures, code, message, details = {}) {
  failures.push({ code, message, details });
}

function formatAge(ms) {
  if (ms === null) return "-";
  return `${Math.round(ms / 1000)}s`;
}

async function main() {
  const failures = [];
  const warnings = [];

  const queue = await runCli(["queue", "status", "--json"]);

  if (!allowInactiveWorker && queue.worker !== "active") {
    addFailure(failures, "worker_not_active", `daemon worker is ${queue.worker}`, {
      lastHeartbeatAt: queue.lastHeartbeatAt,
    });
  }

  if (queue.dlq > 0) {
    addFailure(failures, "queue_dlq_not_empty", `queue DLQ has ${queue.dlq} job(s)`);
  }

  if (queue.paused > 0) {
    addFailure(failures, "queue_paused_not_empty", `queue has ${queue.paused} paused job(s)`);
  }

  const queueAge = ageMs(queue.oldestEnqueuedAt);
  if (queueAge !== null && queueAge > maxQueueAgeMs) {
    addFailure(failures, "queue_oldest_too_old", `oldest queue job age is ${formatAge(queueAge)}`, {
      oldestEnqueuedAt: queue.oldestEnqueuedAt,
      maxQueueAgeMs,
    });
  }

  const report = {
    pass: failures.length === 0,
    checkedAt: new Date().toISOString(),
    thresholds: {
      requireWorkerActive: !allowInactiveWorker,
      maxQueueAgeMs,
    },
    queue,
    failures,
    warnings,
  };

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`releaseGate=${report.pass ? "pass" : "fail"} checkedAt=${report.checkedAt}\n`);
    process.stdout.write(
      `queue worker=${queue.worker} active=${queue.active} paused=${queue.paused} dlq=${queue.dlq} ` +
      `oldestAge=${formatAge(queueAge)}\n`,
    );
    for (const failure of failures) {
      process.stdout.write(`FAIL ${failure.code}: ${failure.message}\n`);
    }
    for (const warning of warnings) {
      process.stdout.write(`WARN ${warning.code}: ${warning.message}\n`);
    }
  }

  process.exit(report.pass ? 0 : 1);
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[release-gate] ${message}\n`);
  process.exit(1);
});
