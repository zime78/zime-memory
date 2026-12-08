/**
 * API·worker 가 서로 다른 HOME 을 써도 명시한 공유 queue 의 heartbeat 를 같이 본다.
 * 실제 사용자 HOME 은 건드리지 않고 임시 디렉터리만 사용한다.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

let root: string;
let originalHome: string | undefined;
let originalQueueDir: string | undefined;
let heartbeat: typeof import("../src/services/daemonHeartbeat.js");

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "zime-heartbeat-shared-"));
  originalHome = process.env.HOME;
  originalQueueDir = process.env.ZIME_JOB_QUEUE_DIR;
  process.env.HOME = path.join(root, "writer-home");
  process.env.ZIME_JOB_QUEUE_DIR = path.join(root, "shared-queue");
  heartbeat = await import("../src/services/daemonHeartbeat.js");
});

after(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalQueueDir === undefined) delete process.env.ZIME_JOB_QUEUE_DIR;
  else process.env.ZIME_JOB_QUEUE_DIR = originalQueueDir;
  await rm(root, { recursive: true, force: true });
});

test("서로 다른 HOME 의 writer/reader 가 명시한 공유 queue heartbeat 를 본다", async () => {
  const queueDir = path.join(root, "shared-queue");
  process.env.ZIME_JOB_QUEUE_DIR = queueDir;
  process.env.HOME = path.join(root, "writer-home");

  assert.equal(heartbeat.getHeartbeatPath(), path.join(queueDir, "heartbeat.json"));
  await heartbeat.touchHeartbeat();

  process.env.HOME = path.join(root, "reader-home");
  assert.equal(heartbeat.getHeartbeatPath(), path.join(queueDir, "heartbeat.json"));
  assert.equal(await heartbeat.isDaemonAlive(), true);
  assert.ok((await stat(path.join(queueDir, "heartbeat.json"))).isFile());
});

test("queue env 미설정 시 기존 HOME 경로를 유지한다", async () => {
  const legacyHome = path.join(root, "legacy-home");
  delete process.env.ZIME_JOB_QUEUE_DIR;
  process.env.HOME = legacyHome;

  const expected = path.join(legacyHome, ".zime-memory", "data", "heartbeat.json");
  assert.equal(heartbeat.getHeartbeatPath(), expected);
  await heartbeat.touchHeartbeat();
  assert.equal(await heartbeat.isDaemonAlive(), true);
});

test("공유 queue heartbeat 가 없거나 stale 이면 daemon 이 아니라고 판정한다", async () => {
  const queueDir = path.join(root, "missing-stale-queue");
  process.env.ZIME_JOB_QUEUE_DIR = queueDir;
  process.env.HOME = path.join(root, "unrelated-home");

  assert.equal(await heartbeat.isDaemonAlive(), false);
  await heartbeat.touchHeartbeat();
  const staleAt = new Date(Date.now() - 120_000);
  await utimes(heartbeat.getHeartbeatPath(), staleAt, staleAt);
  assert.equal(await heartbeat.isDaemonAlive(), false);
});
