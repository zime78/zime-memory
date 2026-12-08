/**
 * daemon heartbeat 관리
 *
 * daemon 이 worker loop 와 함께 10초 간격으로 heartbeat mtime 을 갱신한다.
 * `ZIME_JOB_QUEUE_DIR`가 명시되면 API·worker가 공유하는 queue 안에 두고,
 * 미설정이면 기존 `~/.zime-memory/data/heartbeat.json`을 유지한다. CLI 측
 * `memorySave/Update/Delete`가 큐 분기 직전에 이 파일이 신선한지 확인한다.
 *
 * stale 검출 시 CLI 는 sync fallback 으로 전환 (Phase 0+1 동작 유지).
 */

import { mkdir, writeFile, stat } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { homedir } from "os";
import { config } from "../config.js";

/** 명시한 공유 queue를 우선하는 heartbeat 파일 경로 */
export function getHeartbeatPath(): string {
  const queueDir = process.env.ZIME_JOB_QUEUE_DIR;
  if (queueDir) return path.join(queueDir, "heartbeat.json");
  return path.join(homedir(), ".zime-memory", "data", "heartbeat.json");
}

/** heartbeat 디렉토리 보장 */
async function ensureHeartbeatDir(): Promise<void> {
  const p = getHeartbeatPath();
  const dir = path.dirname(p);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }
}

/**
 * heartbeat 파일을 갱신한다 (daemon 측에서 주기적으로 호출).
 *
 * @returns 갱신 시각 (epoch ms)
 */
export async function touchHeartbeat(): Promise<number> {
  await ensureHeartbeatDir();
  const ts = Date.now();
  const json = JSON.stringify({ pid: process.pid, ts }, null, 0);
  await writeFile(getHeartbeatPath(), json, "utf-8");
  return ts;
}

/**
 * daemon 활성 여부를 검사한다 (CLI 측에서 호출).
 *
 * - heartbeat 파일이 없으면 false
 * - mtime 이 `config.asyncSync.heartbeatTimeoutMs` 초과면 false (stale)
 *
 * @returns daemon 활성 시 true
 */
export async function isDaemonAlive(): Promise<boolean> {
  const p = getHeartbeatPath();
  if (!existsSync(p)) return false;
  try {
    const st = await stat(p);
    const ageMs = Date.now() - st.mtimeMs;
    return ageMs < config.asyncSync.heartbeatTimeoutMs;
  } catch {
    return false;
  }
}
