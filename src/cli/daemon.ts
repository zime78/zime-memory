/**
 * 장기 실행 데몬
 * MCP 서버(`src/index.ts`)에서 주기 스케줄러만 추출해 독립 실행 가능하게 만든 모듈이다.
 * CLI 서브커맨드 `zime-memory daemon` 에서 호출되어 TTL / 자동 백업 /
 * soft-delete purge / 캐시 프루닝 타이머를 기동한다.
 *
 * MCP 서버 부분(Server, StdioServerTransport, 도구 핸들러 등)은 포함하지 않는다.
 * 초기화 로직은 Phase 1~2 동안 `src/index.ts` 와 중복을 허용하며,
 * Phase 3 에서 consolidation 예정이다.
 */

import "../env.js";
import { config } from "../config.js";
import { checkHealth } from "../services/healthCheck.js";
import {
  ensureCollection,
  deleteExpiredDrafts,
  getCollectionInfo,
  purgeExpiredQdrantDeletes,
} from "../services/qdrantService.js";
import { runAutoBackupProcess, type AutoBackupReason } from "../services/autoBackupRunner.js";
import { info, warn, error as logError } from "../utils/logger.js";
import { initMinio } from "../services/minioService.js";
import {
  initSqlcipher,
  closeSqlcipher,
  isSqlcipherReady,
  countSecrets,
  purgeExpiredDeletes,
} from "../services/sqlcipherService.js";
import {
  validateSqlcipherIntegrity,
  validateQdrantIntegrity,
  updateSqlcipherWatermark,
  updateQdrantWatermark,
  ensureSafetyBackupDir,
} from "../services/safetyService.js";
import {
  initCache,
  closeCache,
  pruneCache,
} from "../services/cacheService.js";
import { initVaultwarden } from "../services/vaultwardenSync.js";
import {
  startMonitoring,
  stopMonitoring,
  isOnline,
} from "../services/connectionMonitor.js";
import * as jobQueue from "../services/jobQueue.js";
import type {
  Job,
  ReembedPayload,
  AiEnrichPayload,
} from "../services/jobQueue.js";
import { touchHeartbeat } from "../services/daemonHeartbeat.js";
import { commitMemoryEmbedding, getMemoryById, recordMemoryEmbeddingFailure } from "../services/qdrantService.js";
import { generateEmbedding } from "../services/embeddingService.js";
import { acquireDaemonLock, releaseDaemonLock } from "../services/daemonLock.js";
import { planPurgeSchedule, startPurgeScheduler } from "./purgeSchedule.js";

/** Phase 2 — 동일 worker 사이클 내에서 attempts 임계값 (DLQ 전환) */
const MAX_JOB_ATTEMPTS = 3;

async function executeAutoBackup(reason: AutoBackupReason, label: string): Promise<void> {
  /*
   * 통합 백업은 Qdrant/MinIO/SQLCipher 작업을 순차 수행하므로 단일 I/O timeout보다 길어야 한다.
   * worker는 별도 process group으로 격리되어 이 시간 동안에도 daemon heartbeat는 계속된다.
   */
  const processTimeoutMs = Math.max(config.backup.opTimeoutMs * 4, 10 * 60_000);
  const result = await runAutoBackupProcess(reason, processTimeoutMs);
  const summary = result.stdout
    .split("\n")
    .find((line) => line.startsWith("AUTO_BACKUP_RESULT="));
  if (result.stderr.trim()) {
    warn(`[AUTO-BACKUP] ${label} child stderr: ${result.stderr.trim()}`);
  }
  info(
    `[AUTO-BACKUP] ${label} child 완료: pid=${result.pid}, ${summary?.slice("AUTO_BACKUP_RESULT=".length) ?? "결과 마커 없음"}`,
  );
}

/**
 * TTL 정리(5분 주기)와 자동 백업(6시간 주기)이 같은 tick 에 겹쳐 Qdrant/메모리를
 * 동시에 압박하는 것을 막는 가드. 6h = 72×5m 라 주기 백업은 항상 TTL tick 과 정렬되므로,
 * 하나가 도는 동안 다른 하나는 이번 tick 을 건너뛴다.
 */
let heavyOpActive = false;

/** runDaemon 호출 옵션 (CLI 플래그에서 주입) */
export interface DaemonOptions {
  /** 자동 백업 간격(시간). 기본은 config.backup.intervalHours */
  intervalHours?: number;
  /** 자동 백업 스케줄러 건너뛰기 */
  skipBackup?: boolean;
  /** TTL 정리 스케줄러 건너뛰기 */
  skipTtl?: boolean;
  /** soft-delete purge 스케줄러 건너뛰기 */
  skipPurge?: boolean;
  /** 캐시 pruning 스케줄러 건너뛰기 */
  skipCache?: boolean;
}

/**
 * Phase 2 worker — Job 1건을 dequeue 후 kind 별 처리기로 위임한다.
 *
 * @param job dequeue 된 작업
 */
async function processJob(job: Job): Promise<void> {
  switch (job.kind) {
    case "reembed":
      return processReembedJob(job.payload as ReembedPayload, job.attempts + 1 >= MAX_JOB_ATTEMPTS);
    case "ai_enrich":
      return processAiEnrichJob(job.payload as AiEnrichPayload);
    default: {
      const _exhaustive: never = job.kind;
      throw new Error(`unknown job kind: ${String(_exhaustive)}`);
    }
  }
}

/**
 * ai_enrich kind — Phase 3 §5 AI 풍부화 워커.
 * 본 PR 은 scaffold — 실제 처리 로직 (Codex 호출, JSON 검증, PII 스캔,
 * append-content 호출) 은 phase 3 별도 PR.
 *
 * 본 PR 동작: log 만 남기고 markDone — 향후 phase 3 에서 본 함수 본문 교체.
 */
async function processAiEnrichJob(p: AiEnrichPayload): Promise<void> {
  info(
    `[WORKER] ai_enrich scaffold (memoryId=${p.memoryId} idempotencyKey=${p.idempotencyKey.slice(0, 12)}…) — phase 3 미구현`
  );
  /* phase 3 잔여 작업:
   *   1. Codex CLI subprocess (auth: ~/codex-auth-backup/auth-*.json)
   *   2. 풍부화 JSON: { external_urls, related_section_md }
   *   3. 검증: URL HEAD 200, PII scan 99% (P9 패치)
   *   4. memoryUpdate({ id, appendContent: enrichmentBlock }) 호출 (PR-2 의존)
   *   (wiki 백링크/로그 연동 단계는 wiki 기능 제거(2026-08-07)로 폐기됨)
   */
}

/**
 * reembed kind — Phase 5 (memorysave-update-async-detach) 의 background embedding 재계산.
 *
 * 흐름:
 *   1. 현재 메모리의 제목·본문을 읽어 임베딩을 생성한다.
 *   2. 같은 본문과 제목에만 벡터 및 완료 상태를 기록한다.
 */
async function processReembedJob(p: ReembedPayload, finalAttempt: boolean): Promise<void> {
  const t0 = Date.now();
  const current = (await getMemoryById(p.memoryId, false, true))?.payload;
  if (!current) throw new Error(`임베딩할 메모리가 없습니다 (ID: ${p.memoryId}).`);
  let text = p.text;
  if (p.store === "general" && typeof current.content === "string") {
    const { title, content } = current;
    text = typeof title === "string" && title ? `${title}\n\n${content}` : content;
  }
  try {
    const vector = await generateEmbedding(text, "document");
    if (!await commitMemoryEmbedding(p.memoryId, vector, current)) {
      throw new Error(`임베딩을 계산하는 동안 메모리가 변경됐습니다 (ID: ${p.memoryId}).`);
    }
  } catch (err) {
    if (finalAttempt) {
      try {
        await recordMemoryEmbeddingFailure(p.memoryId, current);
      } catch (markErr) {
        warn(`[WORKER] 임베딩 실패 상태 기록 실패 (id=${p.memoryId}): ${markErr}`);
      }
    }
    throw err;
  }
  info(`[WORKER] reembed 완료 (id=${p.memoryId}, took=${Date.now() - t0}ms, store=${p.store})`);
}

/**
 * Phase 2 worker loop — daemon 와 함께 시작되며 SIGTERM 시 종료된다.
 *
 * polling 간격은 `config.asyncSync.workerIntervalMs` (기본 1초). dequeue 된 job
 * 이 있으면 `processJob` 후 markDone, 실패 시 attempts < 3 면 markRetry,
 * 그 외 markDlq.
 *
 * Phase 4 — graceful shutdown:
 *   현재 처리 중인 job 의 promise (processJob → markDone/markRetry/markDlq 까지 포함)를
 *   `currentJobRef.value` 에 저장한다. shutdown handler 가 이 promise 를 await 하여
 *   in-flight job 이 markDone 까지 안전하게 종료되도록 보장한다.
 *
 * @param running - daemon 메인이 종료 시 false 로 설정하는 가변 플래그 객체
 * @param currentJobRef - 현재 in-flight job promise 참조. shutdown 대기에 사용.
 */
async function runJobWorker(
  running: { value: boolean },
  currentJobRef: { value: Promise<void> | null }
): Promise<void> {
  const intervalMs = Math.max(100, config.asyncSync.workerIntervalMs);
  info(`[WORKER] job worker 시작 (polling ${intervalMs}ms)`);
  while (running.value) {
    let job: Job | null = null;
    try {
      job = await jobQueue.dequeue();
    } catch (err) {
      logError("[WORKER] dequeue 실패:", err);
    }
    if (!job) {
      /* shutdown 진행 중이면 polling 대기 없이 즉시 빠져나감 */
      if (!running.value) break;
      await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
      continue;
    }
    /* job 처리 promise 를 만들어 외부에서 await 가능하게 노출.
     * processJob + mark* 까지 한 단위로 묶어 markDone 누락을 방지한다. */
    const jobPromise = (async (currentJob: Job): Promise<void> => {
      try {
        await processJob(currentJob);
        await jobQueue.markDone(currentJob.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const nextAttempts = (currentJob.attempts ?? 0) + 1;

        if (nextAttempts >= MAX_JOB_ATTEMPTS) {
          warn(
            `[WORKER] job DLQ 격리 (jobId=${currentJob.id} memoryId=${currentJob.memoryId} err=${msg})`
          );
          try {
            await jobQueue.markDlq(currentJob.id, msg);
          } catch (markErr) {
            logError("[WORKER] markDlq 실패:", markErr);
          }
        } else {
          warn(
            `[WORKER] job 재시도 (jobId=${currentJob.id} memoryId=${currentJob.memoryId} attempts=${(currentJob.attempts ?? 0) + 1} err=${msg})`
          );
          try {
            await jobQueue.markRetry(currentJob.id, msg);
          } catch (markErr) {
            logError("[WORKER] markRetry 실패:", markErr);
          }
        }
      }
    })(job);
    currentJobRef.value = jobPromise;
    try {
      await jobPromise;
    } finally {
      currentJobRef.value = null;
    }
  }
  info("[WORKER] job worker 종료");
}

/**
 * 데몬을 기동한다.
 * 신호(SIGINT/SIGTERM) 수신 시 타이머를 정리하고 프로세스를 종료한다.
 * 정상 경로에서는 Promise 가 `exit(0)` 이전에 resolve 되지 않는다.
 *
 * @param opts - CLI 플래그로 전달된 옵션
 */
export async function runDaemon(opts: DaemonOptions = {}): Promise<void> {
  if (process.env.ZIME_DAEMON_DISABLED === "true") {
    throw new Error("이 컨테이너의 큐는 별도 워커가 처리합니다.");
  }
  // ── 단일 인스턴스 잠금 (Phase 4) — launchd/cron/수동 실행 중복 방어 ──
  const lockOk = await acquireDaemonLock();
  if (!lockOk) {
    /* 다른 daemon 이 살아있음. launchd 가 즉시 재시작하지 않도록 success exit code(0) 사용. */
    process.exit(0);
  }

  try {
    await jobQueue.recoverProcessingJobs();
  } catch (err) {
    await releaseDaemonLock();
    throw err;
  }

  // ── 초기화 단계: MCP 서버와 동일한 시퀀스 (src/index.ts 32~115줄) ──
  info(`임베딩 프로바이더: ${config.embedding.provider}`);
  if (config.embedding.provider === "off") {
    warn("임베딩이 비활성화되었습니다. 의미 기반 검색을 사용할 수 없습니다.");
  } else if (config.embedding.provider === "local") {
    info(`로컬 임베딩 모델: ${config.embedding.localModel}`);
  }

  info("[DAEMON] 서비스 헬스 체크 시작...");
  const health = await checkHealth();
  info(`Qdrant: ${health.qdrant}`);
  info(`임베딩: ${health.embedding}`);
  info(`MinIO: ${health.minio}`);
  info(`SQLCipher: ${health.sqlcipher}`);

  info("[DAEMON] Qdrant 컬렉션 초기화 중...");
  await ensureCollection();

  if (config.minio.localObjectDir || (config.minio.accessKey && config.minio.secretKey)) {
    try {
      await initMinio();
      info("MinIO 초기화 완료");
    } catch (err) {
      logError("MinIO 초기화 실패 (images/files store 비활성):", err);
    }
  }

  if (config.sqlcipher.encryptionKey) {
    info("[DAEMON] SQLCipher 데이터베이스 초기화 중...");
    try {
      await initSqlcipher();
      info("SQLCipher 초기화 완료");
    } catch (err) {
      logError("SQLCipher 초기화 실패 (secrets store 비활성):", err);
    }
  } else {
    info("SQLCipher: 암호화 키 미설정, secrets store 비활성");
  }

  // 안전백업 디렉터리 준비 (N2) — 쓸 수 없으면 ERROR 로그만 남기고 기동은 계속한다
  if (await ensureSafetyBackupDir()) {
    info(`[DAEMON] 안전백업 디렉터리: ${config.backup.safetyBackupDir}`);
  }

  try {
    await initVaultwarden();
  } catch (err) {
    logError("Vaultwarden 초기화 실패 (동기화 비활성):", err);
  }

  // ── 무결성 검증 ──
  try {
    const qdrantInfo = await getCollectionInfo();
    const qdrantCheck = validateQdrantIntegrity(qdrantInfo.pointsCount);
    if (!qdrantCheck.ok) {
      warn(`[INTEGRITY] ${qdrantCheck.warning}`);
    } else {
      info(`[INTEGRITY] Qdrant 정상 (${qdrantCheck.currentCount}건)`);
    }
  } catch (err) {
    logError("[INTEGRITY] Qdrant 무결성 검증 실패:", err);
  }

  if (isSqlcipherReady()) {
    try {
      const secretsCount = countSecrets();
      const sqlcipherCheck = validateSqlcipherIntegrity(secretsCount.total);
      if (!sqlcipherCheck.ok) {
        warn(`[INTEGRITY] ${sqlcipherCheck.warning}`);
      } else {
        info(`[INTEGRITY] SQLCipher 정상 (${sqlcipherCheck.currentCount}건)`);
      }
    } catch (err) {
      logError("[INTEGRITY] SQLCipher 무결성 검증 실패:", err);
    }
  }

  // ── 읽기 캐시 + 연결 모니터 초기화 ──
  if (config.cache.enabled) {
    initCache();
    startMonitoring();
    info(`[CACHE] 초기화 완료 (현재: ${isOnline() ? "온라인" : "오프라인"})`);
  }

  // ── 스케줄러 기동 ──
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const timeouts: Array<ReturnType<typeof setTimeout>> = [];

  // TTL 자동 만료: 5분 간격
  if (!opts.skipTtl) {
    const TTL_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
    const ttlCleanupTimer = setInterval(async () => {
      if (heavyOpActive) {
        info("TTL 정리 skip (백업 등 무거운 작업 진행 중)");
        return;
      }
      heavyOpActive = true;
      info("TTL 만료 메모리 정리 중...");
      try {
        await deleteExpiredDrafts();
        info("TTL 만료 메모리 정리 완료");
      } catch (err) {
        logError("TTL 만료 메모리 정리 실패:", err);
      } finally {
        heavyOpActive = false;
      }
    }, TTL_CLEANUP_INTERVAL_MS);
    timers.push(ttlCleanupTimer);
    info("[DAEMON] TTL 스케줄러 활성화 (5분 간격)");
  }

  // 자동 백업: opts.intervalHours 또는 config.backup.intervalHours
  const backupHours = opts.intervalHours ?? config.backup.intervalHours;
  if (!opts.skipBackup && backupHours) {
    const BACKUP_INTERVAL_MS = backupHours * 60 * 60 * 1000;

    // 서버 시작 1분 후 첫 백업
    const firstBackup = setTimeout(async () => {
      if (heavyOpActive) {
        info("[AUTO-BACKUP] 시작 백업 skip (다른 무거운 작업 진행 중)");
        return;
      }
      heavyOpActive = true;
      try {
        info("[AUTO-BACKUP] 서버 시작 후 첫 자동 백업 child 실행...");
        await executeAutoBackup("auto-startup", "시작 백업");
      } catch (err) {
        warn(`[AUTO-BACKUP] 시작 백업 실패: ${err}`);
      } finally {
        heavyOpActive = false;
      }
    }, 60_000);
    timeouts.push(firstBackup);

    const backupTimer = setInterval(async () => {
      if (heavyOpActive) {
        info("[AUTO-BACKUP] 주기 백업 skip (다른 무거운 작업 진행 중)");
        return;
      }
      heavyOpActive = true;
      info("[AUTO-BACKUP] 주기적 백업 실행 중...");
      try {
        await executeAutoBackup("auto-scheduled", "주기 백업");
      } catch (err) {
        logError("[AUTO-BACKUP] 실패:", err);
      } finally {
        heavyOpActive = false;
      }
    }, BACKUP_INTERVAL_MS);
    timers.push(backupTimer);
    info(
      `[AUTO-BACKUP] 활성화: ${backupHours}시간 간격, 로컬=${config.backup.localBackupEnabled}`,
    );
  }

  // Soft-delete purge: 24시간 간격 — SOFT_DELETE_RETENTION_DAYS 를 명시한 경우에만 (C18: 미설정 = 무기한 보존)
  // 결정·타이머 생성·기동 안내 로그는 purgeSchedule.ts 가 맡는다(RF11, test/purge-schedule.test.ts 가 가짜 의존성으로
  // 분기를 단정하고 이 문장을 배선 정규식으로 고정한다). 여기서 보존 기간을 직접 읽거나 기본값을 붙이거나 purge 를
  // 직접 부르지 않는다(미설정 환경의 30일 purge 재발 방지).
  const purgeTimer = startPurgeScheduler(planPurgeSchedule(opts, config.backup), {
    setInterval,
    isSqlcipherReady,
    purgeSqlcipher: purgeExpiredDeletes,
    purgeQdrant: purgeExpiredQdrantDeletes,
    info,
    logError,
  });
  if (purgeTimer) timers.push(purgeTimer);

  // 캐시 프루닝: config.cache.pruneIntervalHours
  if (!opts.skipCache && config.cache.enabled) {
    const CACHE_PRUNE_INTERVAL_MS = config.cache.pruneIntervalHours * 60 * 60 * 1000;
    const cacheTimer = setInterval(() => {
      try {
        const pruned = pruneCache(config.cache.maxAgeDays, config.cache.maxEntries);
        if (pruned > 0) info(`[CACHE] ${pruned}건 오래된 캐시 정리`);
      } catch (err) {
        logError("[CACHE] 프루닝 실패:", err);
      }
    }, CACHE_PRUNE_INTERVAL_MS);
    timers.push(cacheTimer);
    info(`[CACHE] 프루닝 스케줄러 활성화: ${config.cache.pruneIntervalHours}시간 간격`);
  }

  // ── Phase 2: heartbeat 갱신 + job worker 기동 ──
  const workerRunning = { value: true };
  const currentJobRef: { value: Promise<void> | null } = { value: null };
  /* heartbeat 즉시 1회 + 10초 간격 갱신 */
  try {
    await touchHeartbeat();
  } catch (err) {
    logError("[DAEMON] heartbeat 초기 갱신 실패:", err);
  }
  const HEARTBEAT_INTERVAL_MS = 10_000;
  const heartbeatTimer = setInterval(async () => {
    try {
      await touchHeartbeat();
    } catch (err) {
      logError("[DAEMON] heartbeat 갱신 실패:", err);
    }
  }, HEARTBEAT_INTERVAL_MS);
  timers.push(heartbeatTimer);
  info("[DAEMON] heartbeat 스케줄러 활성화 (10초 간격)");

  /* job worker — 비동기 백그라운드 루프 (await 하지 않음) */
  void runJobWorker(workerRunning, currentJobRef).catch((err) => {
    logError("[WORKER] worker loop 비정상 종료:", err);
  });

  info(
    `[DAEMON] daemon started — scheduler active (타이머 ${timers.length}개, 지연작업 ${timeouts.length}개)`,
  );

  // ── 신호 처리 → Promise resolve 로 반환 ──
  return new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async (signal: string): Promise<void> => {
      if (shuttingDown) return;
      shuttingDown = true;
      info(`[DAEMON] ${signal} 수신 — 스케줄러 정리 중...`);
      workerRunning.value = false;
      for (const t of timers) clearInterval(t);
      for (const t of timeouts) clearTimeout(t);

      /* Phase 4 — graceful shutdown:
       * 현재 in-flight job 의 promise 가 markDone/markRetry/markDlq 까지 끝나도록
       * config.asyncSync.shutdownTimeoutMs 안에 대기한다. 초과 시 강제 종료. */
      const inflight = currentJobRef.value;
      if (inflight) {
        const timeoutMs = Math.max(0, config.asyncSync.shutdownTimeoutMs);
        info(`[DAEMON] in-flight job 대기 중 (timeout=${timeoutMs}ms)`);
        let timedOut = false;
        const timeoutPromise = new Promise<void>((res) => {
          setTimeout(() => {
            timedOut = true;
            res();
          }, timeoutMs);
        });
        try {
          await Promise.race([inflight, timeoutPromise]);
        } catch (err) {
          logError("[DAEMON] in-flight job 대기 중 오류:", err);
        }
        if (timedOut) {
          warn(
            `[DAEMON] graceful shutdown 타임아웃 ${timeoutMs}ms 초과 — 강제 종료`
          );
        } else {
          info("[DAEMON] in-flight job 처리 완료");
        }
      }

      try {
        stopMonitoring();
      } catch (err) {
        logError("[DAEMON] stopMonitoring 실패:", err);
      }
      try {
        closeCache();
      } catch (err) {
        logError("[DAEMON] closeCache 실패:", err);
      }
      try {
        closeSqlcipher();
      } catch (err) {
        logError("[DAEMON] closeSqlcipher 실패:", err);
      }
      try {
        await releaseDaemonLock();
      } catch (err) {
        logError("[DAEMON] lock 해제 실패:", err);
      }
      info("[DAEMON] 정리 완료 — 프로세스 종료");
      resolve();
      // Promise resolve 직후 명시적 종료 (run-in-background 환경에서 stdio 정리 보장)
      setImmediate(() => process.exit(0));
    };
    process.once("SIGINT", () => {
      void shutdown("SIGINT");
    });
    process.once("SIGTERM", () => {
      void shutdown("SIGTERM");
    });
  });
}
