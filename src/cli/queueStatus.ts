/**
 * `zime-memory queue` 서브커맨드 — Phase 3 운영 가시성 CLI.
 *
 * jobQueue (services/jobQueue.ts) 의 운영 API 를 commander 서브커맨드로 노출하여
 * 운영자가 큐 상태를 조회, DLQ 항목을 재시도, 큐를 강제 처리할 수 있게 한다.
 *
 * 제공 서브커맨드:
 *   - `queue status` : 활성 job 수 + DLQ 수 + 워커 상태 + 평균 처리 시간 (json/text)
 *   - `queue list`   : 활성 job 목록 (status 필터 지원)
 *   - `queue dlq`    : DLQ 항목만 출력
 *   - `queue retry`  : DLQ 항목 1건 또는 전체 재시도
 */

import { Command } from "commander";
import { stat } from "fs/promises";
import { existsSync } from "fs";
import {
  init as initJobQueue,
  getQueueStats,
  listJobs,
  retryDlqJob,
  retryAllDlq,
} from "../services/jobQueue.js";
import { getHeartbeatPath } from "../services/daemonHeartbeat.js";
import { config } from "../config.js";
import { ExitCode } from "./exitCodes.js";
import { writeStdout } from "./io.js";

/* ============================================================================
 * 워커(데몬) 활성 상태 판정
 * ==========================================================================*/

/** 워커 상태 — daemon heartbeat mtime 기준 */
type WorkerState = "active" | "stale" | "down";

/**
 * heartbeat 파일 mtime 으로 daemon 워커 활성 상태를 판정한다.
 *
 * - down  : heartbeat 파일이 없음
 * - active: mtime 이 heartbeatTimeoutMs 이내
 * - stale : mtime 이 heartbeatTimeoutMs 초과
 *
 * @returns 워커 상태 + 마지막 갱신 시각 (epoch ms, 없으면 null)
 */
async function getWorkerState(): Promise<{ state: WorkerState; lastBeatMs: number | null }> {
  const p = getHeartbeatPath();
  if (!existsSync(p)) return { state: "down", lastBeatMs: null };
  try {
    const st = await stat(p);
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs < config.asyncSync.heartbeatTimeoutMs) {
      return { state: "active", lastBeatMs: st.mtimeMs };
    }
    return { state: "stale", lastBeatMs: st.mtimeMs };
  } catch {
    return { state: "down", lastBeatMs: null };
  }
}

/* ============================================================================
 * 출력 포맷터
 * ==========================================================================*/

/** ISO 시각 변환 (epoch ms → ISO 문자열, null 시 "-") */
function tsToIso(ms: number | null): string {
  if (ms === null) return "-";
  return new Date(ms).toISOString();
}

/**
 * JSON 출력 여부 — 서브커맨드 `--json` 과 root-level `--json`(`zime-memory --json queue …`)을
 * 모두 인정한다. optsWithGlobals() 가 상위 명령(queue·root)의 옵션까지 합쳐 준다.
 *
 * @param cmd 현재 실행 중인 queue 하위 명령
 * @returns JSON 으로 출력해야 하면 true
 */
function wantsJson(cmd: Command): boolean {
  return Boolean(cmd.optsWithGlobals<{ json?: boolean }>().json);
}

/* ============================================================================
 * 서브커맨드 등록 — main.ts 에서 호출
 * ==========================================================================*/

/**
 * `zime-memory queue` 서브커맨드를 commander program 에 등록한다.
 *
 * @param program 루트 commander 인스턴스
 */
export function registerQueueCommands(program: Command): void {
  const queueCmd = program
    .command("queue")
    .description(
      "통합 작업 큐 운영 (status/list/dlq/retry — Phase 3 jobQueue)"
    );

  /* ─── queue status ─── */
  queueCmd
    .command("status")
    .description("활성 job 수 + DLQ 수 + 워커 상태 + 가장 오래된 enqueue 시각")
    .option("--json", "JSON 으로 출력 (root-level --json 도 인정)")
    .action(async (_opts: { json?: boolean }, cmd: Command) => {
      await initJobQueue();
      const stats = await getQueueStats();
      const worker = await getWorkerState();
      const out = {
        worker: worker.state,
        lastHeartbeatAt: tsToIso(worker.lastBeatMs),
        active: stats.queued + stats.processing + stats.retrying + stats.paused,
        queued: stats.queued,
        processing: stats.processing,
        retrying: stats.retrying,
        paused: stats.paused,
        dlq: stats.dlq,
        total: stats.total,
        oldestEnqueuedAt: tsToIso(stats.oldestEnqueuedAt),
        queueDir: config.asyncSync.queueDir,
      };
      // 파이프 출력이 잘리지 않도록 stdout 쓰기 완료를 기다린 뒤 종료한다
      if (wantsJson(cmd)) {
        await writeStdout(JSON.stringify(out, null, 2) + "\n");
      } else {
        await writeStdout(
          `worker=${out.worker} lastHeartbeat=${out.lastHeartbeatAt}\n` +
            `active=${out.active} (queued=${out.queued} processing=${out.processing} retrying=${out.retrying} paused=${out.paused})\n` +
            `dlq=${out.dlq} total=${out.total}\n` +
            `oldestEnqueuedAt=${out.oldestEnqueuedAt}\n` +
            `queueDir=${out.queueDir}\n`
        );
      }
      process.exit(ExitCode.Success);
    });

  /* ─── queue list ─── */
  queueCmd
    .command("list")
    .description("활성 job 목록 (status 필터: pending|processing|retrying|paused|dlq)")
    .option("--json", "JSON 으로 출력 (root-level --json 도 인정)")
    .option(
      "--status <name>",
      "status 필터 (queued|processing|retrying|paused|dlq). 'pending' 은 queued 별칭"
    )
    .action(async (opts: { json?: boolean; status?: string }, cmd: Command) => {
      await initJobQueue();
      const raw = (opts.status ?? "").trim().toLowerCase();
      const filter =
        raw === ""
          ? undefined
          : raw === "pending"
            ? "queued"
            : raw;
      const valid = ["queued", "processing", "retrying", "paused", "dlq", "done"] as const;
      type Filter = (typeof valid)[number];
      if (filter !== undefined && !valid.includes(filter as Filter)) {
        process.stderr.write(`[zime-memory] invalid --status: ${opts.status}\n`);
        process.exit(ExitCode.InputError);
      }
      const jobs = await listJobs(filter as Filter | undefined);
      // 출력을 한 문자열로 모아 한 번에 쓰고, 쓰기 완료를 기다린 뒤 종료한다 (파이프 잘림 방지)
      if (wantsJson(cmd)) {
        await writeStdout(JSON.stringify(jobs, null, 2) + "\n");
      } else if (jobs.length === 0) {
        await writeStdout("(no active jobs)\n");
      } else {
        const lines = jobs.map(
          (j) =>
            `  ${j.id} | kind=${j.kind} | status=${j.status} | attempts=${j.attempts}` +
            ` | memoryId=${j.memoryId} | store=${j.store}` +
            ` | createdAt=${tsToIso(j.createdAt)}` +
            (j.lastError ? ` | lastError="${j.lastError}"` : "") +
            "\n"
        );
        await writeStdout(`active jobs: ${jobs.length}\n` + lines.join(""));
      }
      process.exit(ExitCode.Success);
    });

  /* ─── queue dlq ─── */
  queueCmd
    .command("dlq")
    .description("DLQ 항목만 출력")
    .option("--json", "JSON 으로 출력 (root-level --json 도 인정)")
    .action(async (_opts: { json?: boolean }, cmd: Command) => {
      await initJobQueue();
      const jobs = await listJobs("dlq");
      // 출력을 한 문자열로 모아 한 번에 쓰고, 쓰기 완료를 기다린 뒤 종료한다 (파이프 잘림 방지)
      if (wantsJson(cmd)) {
        await writeStdout(JSON.stringify(jobs, null, 2) + "\n");
      } else if (jobs.length === 0) {
        await writeStdout("(no DLQ jobs)\n");
      } else {
        const lines = jobs.map(
          (j) =>
            `  ${j.id} | kind=${j.kind} | attempts=${j.attempts}` +
            ` | memoryId=${j.memoryId} | store=${j.store}` +
            ` | updatedAt=${tsToIso(j.updatedAt)}` +
            (j.lastError ? ` | lastError="${j.lastError}"` : "") +
            "\n"
        );
        await writeStdout(`DLQ jobs: ${jobs.length}\n` + lines.join(""));
      }
      process.exit(ExitCode.Success);
    });

  /* ─── queue retry [job-id] ─── */
  queueCmd
    .command("retry [jobId]")
    .description("DLQ 항목 재시도 (jobId 미지정 시 전체 DLQ 일괄 retry)")
    .action(async (jobId: string | undefined) => {
      await initJobQueue();
      if (jobId) {
        const ok = await retryDlqJob(jobId);
        if (!ok) {
          process.stderr.write(
            `[zime-memory] retry 실패 — jobId 미존재 또는 DLQ 가 아님: ${jobId}\n`
          );
          process.exit(ExitCode.HandlerError);
        }
        await writeStdout(JSON.stringify({ success: true, jobId }) + "\n");
      } else {
        const count = await retryAllDlq();
        await writeStdout(JSON.stringify({ success: true, retried: count }) + "\n");
      }
      process.exit(ExitCode.Success);
    });
}
