/**
 * 작업 큐 (Phase 2)
 *
 * `memorySave/Update` 가 본 저장 직후 후속 작업(embedding 재계산 등)을 큐에 등록하면,
 * daemon worker(`runJobWorker`) 가 백그라운드에서 dequeue → 실제 처리 → markDone 한다.
 *
 * 영속성:
 * - jobs.sqlite           : 활성 job + 완료 job dedup 마커 (transaction 기반 진실의 원천)
 * - jobs.log              : append-only event log (운영 감사/디버그용 best-effort)
 * - jobs-index.json       : legacy 활성 job 인덱스 (첫 init 때 1회 import 후 .bak 보관)
 * - notify/{jobId}.done   : `--wait-sync` 폴링용 완료 신호 파일 (worker가 markDone 시 touch)
 *
 * per-ID FIFO + dedup 정책 (F10):
 * - 같은 memoryId 의 queued/retrying job 이 있으면 신규 enqueue 시 payload 만 덮어쓴다(merge).
 * - 같은 memoryId 가 processing 중이면 신규 job 은 별도 적재. dequeue 가 같은 memoryId 의
 *   직렬 처리를 보장 (currentlyProcessing Set 으로 race 차단).
 *
 * `--wait-sync`는 SQLite의 완료·실패 상태를 조회한다. 기존 완료 파일도 읽는다.
 */

import { mkdir, readFile, writeFile, appendFile, stat, unlink, readdir, rename } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { homedir } from "os";
import { randomUUID } from "crypto";
import Database from "better-sqlite3-multiple-ciphers";
import { warn, info, error as logError } from "../utils/logger.js";

/* ============================================================================
 * 타입 정의
 * ==========================================================================*/

/**
 * Job 종류.
 *
 * - `reembed`: Phase 5 — memorySave/Update 의 embedding 재계산 + Qdrant vector 갱신을 daemon worker 가 background 처리
 * - `ai_enrich`: §A.3 PR-3 scaffold — Phase 3 §5 의 AI 풍부화 워커 (Codex/Karpathy/PII). 본 PR 은 stub 만.
 */
export type JobKind = "reembed" | "ai_enrich";

/**
 * Job 상태 전이: queued → processing → (done | retrying → processing | dlq)
 *
 * `paused` 는 wiki 기능 제거(2026-08-07) 이후 신규로 진입하지 않는 legacy 상태다.
 * 기존 jobs.sqlite 에 남아있는 행을 정상적으로 읽고 `queue status/list` 에 노출하기 위해 유지한다.
 */
export type JobStatus = "queued" | "processing" | "retrying" | "paused" | "done" | "dlq";

/** Queue 가 직접 처리하는 공개 store. secrets 는 후처리 큐 대상에서 제외한다. */
export type QueueStore = "general" | "images" | "files";

/**
 * `reembed` payload — daemon worker 가 텍스트로부터 embedding 을 재계산해 Qdrant vector 만 갱신.
 * payload 는 그대로 보존 (memoryUpdate.ts 의 setMemoryPayload 흐름에서 이미 갱신됨).
 */
export interface ReembedPayload {
  /** 메모리 UUID */
  memoryId: string;
  /** 저장소 종류 — secrets 는 vector 미사용이므로 제외 */
  store: "general" | "images" | "files";
  /** embedding 입력 텍스트 (title + content 또는 description) */
  text: string;
}

/**
 * ai_enrich payload — Phase 3 (§5) 의 AI 풍부화 워커가 사용.
 * 본 PR 은 scaffold — 실제 Codex 호출/Karpathy JSON/PII 스캔/append-content 호출
 * 은 phase 3 별도 PR. 본 PR 은 enqueue + idempotency + stub processor 까지.
 *
 * idempotency key: parent_memoryId + contentHashWithoutMarkers
 *   - 같은 부모 메모리 + 같은 원본 본문 (enrichment 섹션 제외) → 동일 hash
 *   - 양방향 백링크 보강 시 cycle 방지의 핵심 가드 (P7 패치)
 */
export interface AiEnrichPayload {
  /** 풍부화 대상 부모 메모리 UUID */
  memoryId: string;
  /** 저장소 종류 — 현재 general 만 지원 (knowledge/reference 등 카테고리 가드는 phase 3) */
  store: "general";
  /** idempotency hash — sha256(parent_memoryId + content_with_markers_stripped) 의 hex */
  idempotencyKey: string;
  /** 원본 본문 (marker strip 적용 전) — phase 3 워커 입력. 본 PR 에서는 미사용. */
  contentRaw?: string;
  /** 부모 ID (cycle 가드용 — depth ≥ 1 차단 정책에 사용 가능) */
  parentId?: string;
}

/** 모든 Job payload 의 union — kind 별 분기 */
export type JobPayload = ReembedPayload | AiEnrichPayload;

/** 큐 한 항목 */
export interface Job {
  /** Job UUID */
  id: string;
  /** Job 종류 */
  kind: JobKind;
  /** 같은 memoryId 의 직렬화 키 */
  memoryId: string;
  /** 저장소 종류 (logging/디버그용) */
  store: QueueStore;
  /** Job payload — kind 에 따라 형태가 다르다 */
  payload: JobPayload;
  /** 현재 상태 */
  status: JobStatus;
  /** 시도 횟수 */
  attempts: number;
  /** 마지막 실패 사유 */
  lastError?: string;
  /** 생성 시각 (epoch ms) */
  createdAt: number;
  /** 갱신 시각 (epoch ms) */
  updatedAt: number;
}

/** Job 입력 (id/status/attempts/createdAt/updatedAt 자동 부여) */
export type JobInput = Omit<
  Job,
  "id" | "status" | "attempts" | "createdAt" | "updatedAt"
>;

/* ============================================================================
 * 상수 + 경로 결정
 * ==========================================================================*/

/** 기본 큐 디렉토리 (`ZIME_JOB_QUEUE_DIR` env 로 오버라이드) */
function getQueueDir(): string {
  return (
    process.env.ZIME_JOB_QUEUE_DIR ||
    path.join(homedir(), ".zime-memory", "data", "queue")
  );
}

/** append-only event log */
function getLogPath(): string {
  return path.join(getQueueDir(), "jobs.log");
}

/** 활성 job 인덱스 (jobs.log 재플레이 결과 캐시) */
function getIndexPath(): string {
  return path.join(getQueueDir(), "jobs-index.json");
}

/** transaction 기반 queue sqlite */
function getQueueDbPath(): string {
  return path.join(getQueueDir(), "jobs.sqlite");
}

/** `--wait-sync` 폴링용 신호 디렉토리 */
function getNotifyDir(): string {
  return path.join(getQueueDir(), "notify");
}

/** 신호 파일 경로 */
function getNotifyFilePath(jobId: string): string {
  return path.join(getNotifyDir(), `${jobId}.done`);
}

/* ============================================================================
 * 모듈 상태
 * ==========================================================================*/

/** 같은 memoryId 의 직렬화를 위한 processing 추적 */
const currentlyProcessing = new Set<string>();

/** sqlite 핸들 (lazy) */
let jobDb: Database.Database | null = null;

/** init 1회 보장 플래그 */
let initialized = false;

/* ============================================================================
 * 유틸 — directory/sqlite 초기화
 * ==========================================================================*/

/** 큐 디렉토리 + notify 디렉토리 보장 */
async function ensureDirs(): Promise<void> {
  const qdir = getQueueDir();
  if (!existsSync(qdir)) {
    await mkdir(qdir, { recursive: true });
  }
  const ndir = getNotifyDir();
  if (!existsSync(ndir)) {
    await mkdir(ndir, { recursive: true });
  }
}

interface JobRow {
  id: string;
  kind: JobKind;
  memory_id: string;
  store: QueueStore;
  payload_json: string;
  status: JobStatus;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

function rowToJob(row: JobRow): Job {
  return {
    id: row.id,
    kind: row.kind,
    memoryId: row.memory_id,
    store: row.store,
    payload: JSON.parse(row.payload_json) as JobPayload,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function bindJob(job: Job): {
  id: string;
  kind: JobKind;
  memory_id: string;
  store: QueueStore;
  payload_json: string;
  status: JobStatus;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
} {
  return {
    id: job.id,
    kind: job.kind,
    memory_id: job.memoryId,
    store: job.store,
    payload_json: JSON.stringify(job.payload),
    status: job.status,
    attempts: job.attempts,
    last_error: job.lastError ?? null,
    created_at: job.createdAt,
    updated_at: job.updatedAt,
  };
}

function upsertJob(db: Database.Database, job: Job): void {
  const row = bindJob(job);
  db.prepare(`
    INSERT INTO jobs (
      id, kind, memory_id, store, payload_json, status, attempts, last_error, created_at, updated_at
    ) VALUES (
      @id, @kind, @memory_id, @store, @payload_json, @status, @attempts, @last_error, @created_at, @updated_at
    )
    ON CONFLICT(id) DO UPDATE SET
      kind=excluded.kind,
      memory_id=excluded.memory_id,
      store=excluded.store,
      payload_json=excluded.payload_json,
      status=excluded.status,
      attempts=excluded.attempts,
      last_error=excluded.last_error,
      created_at=excluded.created_at,
      updated_at=excluded.updated_at
  `).run(row);
}

/** queue sqlite 핸들을 lazy 로 연다. */
function openJobDb(): Database.Database {
  if (jobDb) return jobDb;
  const db = new Database(getQueueDbPath());
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      store TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS completed_jobs (
      id TEXT PRIMARY KEY,
      completed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status_created ON jobs(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_memory_status ON jobs(memory_id, status);
    CREATE INDEX IF NOT EXISTS idx_jobs_kind_memory_status ON jobs(kind, memory_id, status);
  `);
  jobDb = db;
  return db;
}

async function backupLegacyIndex(indexPath: string): Promise<void> {
  let bakPath = `${indexPath}.bak`;
  if (existsSync(bakPath)) bakPath = `${indexPath}.${Date.now()}.bak`;
  await rename(indexPath, bakPath);
}

async function importLegacyIndexIfNeeded(db: Database.Database): Promise<void> {
  const indexPath = getIndexPath();
  if (!existsSync(indexPath)) return;
  const existing = db.prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number };
  if (existing.count > 0) return;

  try {
    const raw = await readFile(indexPath, "utf-8");
    const data = JSON.parse(raw) as { jobs?: Job[] };
    const jobs = data.jobs ?? [];
    const tx = db.transaction((items: Job[]) => {
      for (const job of items) {
        upsertJob(db, job);
      }
    });
    tx(jobs);
    await backupLegacyIndex(indexPath);
    info(`[jobQueue] legacy jobs-index.json ${jobs.length}건을 SQLite로 import 후 .bak 보관`);
  } catch (err) {
    warn(
      `[jobQueue] jobs-index.json import 실패: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/* ============================================================================
 * 영속화 — jobs.log append
 * ==========================================================================*/

async function persistIndex(): Promise<void> {
  /* SQLite 전환 후 legacy index 파일은 더 이상 진실의 원천이 아니다. */
}

/** jobs.log 에 한 이벤트 append (best-effort) */
async function appendLog(event: Record<string, unknown>): Promise<void> {
  try {
    const line = JSON.stringify({ ts: Date.now(), ...event }) + "\n";
    await appendFile(getLogPath(), line, "utf-8");
  } catch {
    /* log append 실패는 무시 — jobs.sqlite 가 진실의 원천 */
  }
}

/* ============================================================================
 * 외부 API — init
 * ==========================================================================*/

/**
 * 큐 모듈을 초기화한다.
 * - 디렉토리 보장
 * - jobs-index.json legacy import → jobs.sqlite 이관
 * - queue sqlite 오픈
 *
 * 같은 프로세스에서 중복 호출되어도 첫 호출에서만 실제 IO 가 발생한다.
 */
export async function init(): Promise<void> {
  if (initialized) return;
  await ensureDirs();
  const db = openJobDb();
  await importLegacyIndexIfNeeded(db);
  initialized = true;
  const count = (db.prepare("SELECT COUNT(*) AS count FROM jobs").get() as { count: number }).count;
  info(`[jobQueue] init 완료 (활성 job=${count}, dir=${getQueueDir()})`);
}

/** 워커 잠금을 획득한 시작 경로에서만 이전 워커의 중단된 작업을 복구한다. */
export async function recoverProcessingJobs(): Promise<void> {
  await init();
  openJobDb().prepare(`
    UPDATE jobs
    SET status = 'retrying',
        attempts = attempts + 1,
        updated_at = ?
    WHERE status = 'processing'
  `).run(Date.now());
}

/* ============================================================================
 * 외부 API — enqueue / dequeue / mark*
 * ==========================================================================*/

/**
 * 같은 memoryId + kind 의 활성 queued/retrying job 을 찾는다 (processing 제외).
 * 대기 중인 작업이 여러 건이면 가장 최근 작업을 갱신한다.
 *
 * kind 를 함께 비교해 reembed + ai_enrich 가 동시 enqueue 될 때 서로 덮어쓰지 않도록 한다.
 */
function findActiveSameMemoryJob(db: Database.Database, memoryId: string, kind: JobKind): Job | null {
  const row = db.prepare(`
    SELECT * FROM jobs
    WHERE memory_id = ?
      AND kind = ?
      AND status IN ('queued', 'retrying')
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(memoryId, kind) as JobRow | undefined;
  return row ? rowToJob(row) : null;
}

/**
 * 새 job 을 적재한다.
 * - 같은 memoryId 의 queued/retrying job 이 있으면 그 job 의 payload 를 덮어쓰기 (병합 dedup)
 * - 대기 작업이 없으면 신규 job 적재 (실행 중인 job 은 그대로 유지)
 *
 * @returns 적재된(또는 병합된 후의) jobId
 */
export async function enqueue(input: JobInput): Promise<string> {
  // [P3-5] secrets 런타임 거부 — QueueStore 타입("general"|"images"|"files")은
  // 컴파일 타임 가드일 뿐이라 JS 직접 호출/타입 우회(as any)를 막지 못한다.
  // 큐 저장소(jobs.sqlite/jobs.log)는 평문이므로 secrets 페이로드 유입을 런타임에서 차단한다.
  if ((input.store as string) === "secrets") {
    throw new Error(
      "jobQueue.enqueue: store 'secrets' is not allowed in the job queue (plaintext jobs.sqlite/jobs.log)"
    );
  }
  await init();
  const now = Date.now();
  const db = openJobDb();
  const tx = db.transaction(() => {
    const existing = findActiveSameMemoryJob(db, input.memoryId, input.kind);
    if (existing) {
      existing.payload = input.payload;
      existing.kind = input.kind;
      existing.store = input.store;
      existing.updatedAt = now;
      upsertJob(db, existing);
      return { id: existing.id, merged: true };
    }
    const id = randomUUID();
    const job: Job = {
      id,
      kind: input.kind,
      memoryId: input.memoryId,
      store: input.store,
      payload: input.payload,
      status: "queued",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
    };
    upsertJob(db, job);
    return { id, merged: false };
  });
  const result = tx() as { id: string; merged: boolean };
  await appendLog({
    event: result.merged ? "merge" : "enqueue",
    jobId: result.id,
    memoryId: input.memoryId,
    kind: input.kind,
  });
  return result.id;
}

/**
 * 디스크 `jobs-index.json` 을 다시 읽어 in-memory `activeJobs` 와 병합한다.
 *
 * **이유**: enqueue/dequeue/markDone 은 같은 프로세스 내에서는 in-memory 상태를 유지하지만,
 * CLI 프로세스가 enqueue 한 항목은 daemon 프로세스의 in-memory 에 즉시 반영되지 않는다.
 * daemon worker 의 `dequeue` 호출 직전 디스크와 동기화해야 cross-process 적재가 처리된다.
 *
 * 충돌 정책:
 * - 디스크에만 있는 job → activeJobs 에 신규 추가 (CLI가 적재한 신규 항목)
 * - 둘 다 있고 in-memory status 가 더 진행됨(processing) → in-memory 유지
 * - 둘 다 있고 디스크 status 가 더 진행됨 → 디스크 반영
 * - in-memory 에만 있는데 디스크에 없으면 → 다른 프로세스가 markDone 한 것 → activeJobs 에서 제거
 */
async function reconcileWithDisk(): Promise<void> {
  /* SQLite 전환 후 cross-process 최신 상태는 DB transaction 이 보장한다. */
}

/**
 * worker 가 다음 job 을 가져간다.
 * - currentlyProcessing 에 없는 memoryId 의 queued/retrying job 중 가장 오래된 것 1건
 * - 없으면 null
 *
 * 반환된 job 은 status=processing 으로 갱신되고 currentlyProcessing 에 추가된다.
 *
 * 호출 시 디스크와 reconcile — CLI 프로세스가 enqueue 한 신규 job 을 발견한다.
 */
export async function dequeue(): Promise<Job | null> {
  await init();
  const db = openJobDb();
  const tx = db.transaction((): Job | null => {
    const rows = db.prepare(`
      SELECT * FROM jobs
      WHERE status IN ('queued', 'retrying')
        AND NOT EXISTS (
          SELECT 1 FROM jobs processing
          WHERE processing.memory_id = jobs.memory_id
            AND processing.status = 'processing'
        )
      ORDER BY created_at ASC, rowid ASC
    `).all() as JobRow[];
    for (const row of rows) {
      const job = rowToJob(row);
      if (currentlyProcessing.has(job.memoryId)) continue;
      job.status = "processing";
      job.updatedAt = Date.now();
      upsertJob(db, job);
      return job;
    }
    return null;
  });
  const candidate = tx() as Job | null;
  if (!candidate) return null;
  currentlyProcessing.add(candidate.memoryId);
  await appendLog({ event: "dequeue", jobId: candidate.id, memoryId: candidate.memoryId });
  return candidate;
}

/**
 * job 을 완료 처리한다.
 * - activeJobs 에서 제거
 * - jobs-completed.sqlite 에 jobId 영속
 * - notify/{jobId}.done 파일 touch (case B `--wait-sync` 용)
 * - in-memory resolver 호출 (case A `--wait-sync` 용)
 */
export async function markDone(jobId: string): Promise<void> {
  await init();
  const db = openJobDb();
  const tx = db.transaction((): Job | null => {
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
    if (!row) return null;
    const found = rowToJob(row);
    db.prepare("DELETE FROM jobs WHERE id = ?").run(jobId);
    db.prepare("INSERT OR REPLACE INTO completed_jobs (id, completed_at) VALUES (?, ?)").run(
      jobId,
      Date.now(),
    );
    return found;
  });
  const job = tx() as Job | null;
  if (!job) return;
  currentlyProcessing.delete(job.memoryId);
  /* notify 파일 touch (cross-process wait) */
  try {
    await writeFile(getNotifyFilePath(jobId), String(Date.now()), "utf-8");
  } catch {
    /* notify 실패는 무시 — sqlite 영속이 진실 */
  }
  await appendLog({ event: "done", jobId, memoryId: job.memoryId });
}

/**
 * job 을 재시도 상태로 전환한다 (attempts++).
 * worker loop 에서 attempts 가 임계값 미만일 때 호출.
 */
export async function markRetry(jobId: string, errorMsg: string): Promise<void> {
  await init();
  const db = openJobDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) return;
  const job = rowToJob(row);
  const attempts = job.attempts + 1;
  db.prepare(`
    UPDATE jobs
    SET status = 'retrying', attempts = ?, last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(attempts, errorMsg, Date.now(), jobId);
  currentlyProcessing.delete(job.memoryId);
  await appendLog({ event: "retry", jobId, memoryId: job.memoryId, attempts });
}

/**
 * job 을 DLQ 로 격리한다 (attempts >= 임계값 도달 시).
 * activeJobs 에서 제거하지 않고 status=dlq 만 변경 — `queue dlq` CLI 가 조회 가능.
 */
export async function markDlq(jobId: string, errorMsg: string): Promise<void> {
  await init();
  const db = openJobDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row) return;
  const job = rowToJob(row);
  db.prepare(`
    UPDATE jobs
    SET status = 'dlq', last_error = ?, updated_at = ?
    WHERE id = ?
  `).run(errorMsg, Date.now(), jobId);
  currentlyProcessing.delete(job.memoryId);
  await appendLog({ event: "dlq", jobId, memoryId: job.memoryId, attempts: job.attempts });
}

/**
 * jobId 가 완료 마커 sqlite 에 존재하는지 확인 (restore dedup 용).
 */
export async function isComplete(jobId: string): Promise<boolean> {
  await init();
  try {
    const db = openJobDb();
    const row = db.prepare("SELECT id FROM completed_jobs WHERE id = ?").get(jobId) as
      | { id: string }
      | undefined;
    return !!row;
  } catch {
    return false;
  }
}

/** 현재 프로세스와 별도 워커에서 끝난 작업을 같은 방법으로 확인한다. */
export async function waitForJobOutcome(
  jobId: string,
  timeoutMs: number,
): Promise<"synced" | "failed" | "timeout"> {
  await init();
  const deadline = Date.now() + timeoutMs;
  const status = openJobDb().prepare("SELECT status FROM jobs WHERE id = ?");
  while (true) {
    if (await isComplete(jobId) || existsSync(getNotifyFilePath(jobId))) return "synced";
    const row = status.get(jobId) as { status: JobStatus } | undefined;
    if (row?.status === "dlq") return "failed";
    const remaining = deadline - Date.now();
    if (remaining <= 0) return "timeout";
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
}

export async function waitForCompletion(jobId: string, timeoutMs: number): Promise<boolean> {
  return await waitForJobOutcome(jobId, timeoutMs) === "synced";
}

/**
 * 같은 memoryId 의 활성 job 1건을 조회한다 (memory_get / memory_list 합산용).
 *
 * **중요**: 단발 CLI 프로세스에서 호출 시 in-memory `activeJobs` 는 첫 init() 시점의
 * 스냅샷이고 daemon worker 의 변경(markDone 으로 인한 제거)을 보지 못한다.
 * 따라서 `jobs-index.json` 을 매 호출 재로드하여 최신 상태를 반영한다. daemon worker
 * 는 markDone 시 index 에서 제거하므로, disk 에 없으면 active 가 아닌 것이다.
 *
 * @returns queued/retrying/processing 상태의 가장 최근 job 또는 null
 */
export async function queryByMemoryId(memoryId: string): Promise<Job | null> {
  await init();
  const db = openJobDb();
  const row = db.prepare(`
    SELECT * FROM jobs
    WHERE memory_id = ? AND status != 'dlq'
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(memoryId) as JobRow | undefined;
  return row ? rowToJob(row) : null;
}

/* ============================================================================
 * 외부 API — 운영 가시성 (Phase 3 에서 본격 사용)
 * ==========================================================================*/

/** 현재 활성 job 의 통계 (queue status CLI 에서 사용) */
export async function getQueueStats(): Promise<{
  queued: number;
  retrying: number;
  paused: number;
  processing: number;
  dlq: number;
  total: number;
  oldestEnqueuedAt: number | null;
}> {
  await init();
  const db = openJobDb();
  const rows = db.prepare("SELECT status, COUNT(*) AS count FROM jobs GROUP BY status").all() as
    Array<{ status: JobStatus; count: number }>;
  let queued = 0;
  let retrying = 0;
  let paused = 0;
  let processing = 0;
  let dlq = 0;
  for (const row of rows) {
    if (row.status === "queued") queued = row.count;
    if (row.status === "retrying") retrying = row.count;
    if (row.status === "paused") paused = row.count;
    if (row.status === "processing") processing = row.count;
    if (row.status === "dlq") dlq = row.count;
  }
  const oldestRow = db.prepare("SELECT MIN(created_at) AS oldest FROM jobs").get() as { oldest: number | null };
  const total = queued + retrying + paused + processing + dlq;
  return {
    queued,
    retrying,
    paused,
    processing,
    dlq,
    total,
    oldestEnqueuedAt: oldestRow.oldest,
  };
}

/**
 * notify 디렉토리에서 30분 이상 된 .done 파일을 정리한다 (운영 hygiene).
 * 대량 누적 방지용 — markDone 시 신호 후 클린업.
 */
export async function pruneNotifyFiles(maxAgeMs: number = 30 * 60 * 1000): Promise<number> {
  await init();
  const dir = getNotifyDir();
  if (!existsSync(dir)) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let pruned = 0;
  try {
    const files = await readdir(dir);
    for (const f of files) {
      if (!f.endsWith(".done")) continue;
      const fp = path.join(dir, f);
      try {
        const st = await stat(fp);
        if (st.mtimeMs < cutoff) {
          await unlink(fp);
          pruned++;
        }
      } catch {
        /* 무시 */
      }
    }
  } catch (err) {
    warn(`[jobQueue] notify prune 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
  return pruned;
}

/* ============================================================================
 * 외부 API — Phase 3 운영 도구 (queue list / queue retry / queue flush)
 * ==========================================================================*/

/**
 * 활성 job 목록을 조회한다 (`queue list` CLI 용).
 *
 * **중요**: 단발 CLI 프로세스에서 호출 시 디스크 `jobs-index.json` 을 강제로 재로드하여
 * daemon worker 의 변경(markDone 으로 인한 제거)을 반영한다.
 *
 * @param status 필터 — 미지정 시 전체 활성 job 반환
 * @returns 매칭 job 배열 (createdAt 오름차순)
 */
export async function listJobs(
  status?: JobStatus
): Promise<Job[]> {
  await init();
  const db = openJobDb();
  const rows = status
    ? db.prepare("SELECT * FROM jobs WHERE status = ? ORDER BY created_at ASC").all(status) as JobRow[]
    : db.prepare("SELECT * FROM jobs ORDER BY created_at ASC").all() as JobRow[];
  return rows.map(rowToJob);
}

/**
 * DLQ 항목을 1건 재시도 상태로 전환한다.
 * status=dlq → retrying 으로 변경, attempts 보존, lastError 클리어.
 *
 * @param jobId  대상 jobId
 * @returns 성공 시 true, 미존재/non-dlq 시 false
 */
export async function retryDlqJob(jobId: string): Promise<boolean> {
  await init();
  const db = openJobDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId) as JobRow | undefined;
  if (!row || row.status !== "dlq") return false;
  const job = rowToJob(row);
  db.prepare(`
    UPDATE jobs
    SET status = 'retrying', attempts = 0, last_error = NULL, updated_at = ?
    WHERE id = ?
  `).run(Date.now(), jobId);
  await appendLog({ event: "retry-dlq", jobId, memoryId: job.memoryId });
  return true;
}

/**
 * DLQ 전체를 retrying 으로 일괄 전환한다 (`queue retry` 무인자 호출용).
 *
 * @returns 전환된 job 수
 */
export async function retryAllDlq(): Promise<number> {
  await init();
  const db = openJobDb();
  const result = db.prepare(`
    UPDATE jobs
    SET status = 'retrying', attempts = 0, last_error = NULL, updated_at = ?
    WHERE status = 'dlq'
  `).run(Date.now());
  const count = result.changes;
  if (count > 0) {
    await appendLog({ event: "retry-dlq-all", count });
  }
  return count;
}

/* ============================================================================
 * 외부 API — 테스트 hook
 * ==========================================================================*/

/**
 * 모듈 상태를 리셋한다 (테스트 전용).
 * Production 코드에서는 호출하지 않는다.
 */
export function _resetForTest(): void {
  currentlyProcessing.clear();
  if (jobDb) {
    try {
      jobDb.close();
    } catch {
      /* 무시 */
    }
    jobDb = null;
  }
  initialized = false;
}

/* ============================================================================
 * 미사용 import 보존 (logError tree-shaking 방지)
 * ==========================================================================*/
void logError;
