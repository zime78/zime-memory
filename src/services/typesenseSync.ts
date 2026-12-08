/**
 * Typesense 동기화 서비스
 * 메모리 저장/수정/삭제 시 Typesense에 비동기로 동기화한다.
 * 실패 시 인메모리 큐에 저장하여 주기적으로 재시도한다.
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import {
  isTypesenseEnabled,
  upsertDocument,
  deleteDocument,
  toTypesenseDoc,
  bulkImport,
} from "./typesenseService.js";
import { info, error as logError } from "../utils/logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const QUEUE_FILE = join(__dirname, "..", "..", "data", "typesense-sync-queue.json");

/** 동기화 큐 항목 타입 */
interface SyncQueueItem {
  action: "upsert" | "delete";
  id: string;
  payload?: Record<string, unknown>;
  retries: number;
  addedAt: number;
}

/** 인메모리 재시도 큐 */
const syncQueue: SyncQueueItem[] = [];

/** 큐 최대 크기 */
const MAX_QUEUE_SIZE = 1000;

/** 최대 재시도 횟수 */
const MAX_RETRIES = 3;

/** 재시도 타이머 ID */
let retryTimer: ReturnType<typeof setInterval> | null = null;

/** 재시도 주기 (30초) */
const RETRY_INTERVAL_MS = 30_000;

/**
 * 메모리 저장/수정 시 Typesense에 동기화한다 (fire-and-forget)
 * 실패 시 큐에 추가하여 재시도한다.
 */
export async function syncUpsert(
  id: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!isTypesenseEnabled()) return;

  const success = await upsertDocument(id, payload);
  if (!success) {
    enqueue({ action: "upsert", id, payload, retries: 0, addedAt: Date.now() });
  }
}

/**
 * 메모리 삭제 시 Typesense에서도 삭제한다 (fire-and-forget)
 * 실패 시 큐에 추가하여 재시도한다.
 */
export async function syncDelete(id: string): Promise<void> {
  if (!isTypesenseEnabled()) return;

  const success = await deleteDocument(id);
  if (!success) {
    enqueue({ action: "delete", id, retries: 0, addedAt: Date.now() });
  }
}

/** 큐를 JSON 파일에 저장한다 */
function saveQueue(): void {
  try {
    const dir = dirname(QUEUE_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(QUEUE_FILE, JSON.stringify(syncQueue), "utf8");
  } catch { /* 저장 실패는 무시 */ }
}

/** 파일에서 큐를 복원한다 */
function loadQueue(): void {
  try {
    if (!existsSync(QUEUE_FILE)) return;
    const data = JSON.parse(readFileSync(QUEUE_FILE, "utf8"));
    if (Array.isArray(data)) {
      syncQueue.push(...data.slice(0, MAX_QUEUE_SIZE));
      if (syncQueue.length > 0) {
        info(`[TYPESENSE] 영속 큐에서 ${syncQueue.length}건 복원`);
        ensureRetryTimer();
      }
    }
  } catch { /* 복원 실패는 무시 */ }
}

// 모듈 로드 시 큐 복원
loadQueue();

/** 큐에 항목을 추가한다 (최대 크기 초과 시 오래된 것부터 폐기) */
function enqueue(item: SyncQueueItem): void {
  if (syncQueue.length >= MAX_QUEUE_SIZE) {
    syncQueue.shift();
  }
  syncQueue.push(item);
  saveQueue();
  ensureRetryTimer();
}

/** 재시도 타이머가 없으면 시작한다 */
function ensureRetryTimer(): void {
  if (retryTimer) return;
  retryTimer = setInterval(() => {
    processRetryQueue().catch((err) =>
      logError(`Typesense 재시도 큐 처리 에러: ${err}`),
    );
  }, RETRY_INTERVAL_MS);
}

/** 큐에 쌓인 항목을 재시도한다 */
export async function processRetryQueue(): Promise<number> {
  if (syncQueue.length === 0) {
    // 큐가 비었으면 타이머 정리
    if (retryTimer) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
    return 0;
  }

  let processed = 0;
  const remaining: SyncQueueItem[] = [];

  for (const item of syncQueue) {
    let success = false;

    if (item.action === "upsert" && item.payload) {
      success = await upsertDocument(item.id, item.payload);
    } else if (item.action === "delete") {
      success = await deleteDocument(item.id);
    }

    if (success) {
      processed++;
    } else if (item.retries < MAX_RETRIES) {
      remaining.push({ ...item, retries: item.retries + 1 });
    } else {
      logError(`Typesense 동기화 포기 [${item.action}:${item.id}] (${MAX_RETRIES}회 재시도 실패)`);
    }
  }

  // 큐 교체 및 영속화
  syncQueue.length = 0;
  syncQueue.push(...remaining);
  saveQueue();

  if (processed > 0) {
    info(`Typesense 재시도 큐: ${processed}건 처리, ${remaining.length}건 남음`);
  }

  return processed;
}

/** 현재 큐 크기 반환 */
export function getQueueSize(): number {
  return syncQueue.length;
}

/**
 * 전체 메모리를 Typesense에 벌크 동기화한다 (재인덱싱용)
 * 기존 컬렉션을 삭제하고 새로 생성한 뒤 모든 데이터를 임포트한다.
 */
export async function bulkSync(
  memories: Array<{ id: string; payload: Record<string, unknown> }>,
): Promise<{ success: number; failed: number }> {
  if (!isTypesenseEnabled()) return { success: 0, failed: 0 };

  const documents = memories.map((m) => toTypesenseDoc(m.id, m.payload));
  return bulkImport(documents);
}
