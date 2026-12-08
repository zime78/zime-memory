export type SyncStatus = "pending" | "synced" | "skipped" | "timeout" | "failed";

export function getWaitSyncTimeoutMs(defaultMs = 30_000): number {
  const raw = process.env.ZIME_WAIT_SYNC_TIMEOUT_MS;
  if (!raw) return defaultMs;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMs;
}
