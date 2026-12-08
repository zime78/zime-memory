/**
 * 백업 서비스
 * Qdrant 스냅샷, MinIO NAS 동기화, SQLCipher 파일 복사의 통합 백업을 담당한다.
 */

import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { info, error as logError } from "../utils/logger.js";
import { stat, unlink, mkdtemp, rm } from "fs/promises";
import { existsSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "node:os";
import { execFile } from "child_process";
import { downloadFileWithCurl } from "./snapshotDownloader.js";
import {
  copyBufferWithProcess,
  copyFileWithProcess,
  listFilesWithProcess,
  pathExistsWithProcess,
  removeFileWithProcess,
  waitForWritableDirectoryWithProcess,
} from "./filesystemCopier.js";
import {
  listObjects,
  downloadObject,
  resolveBucket,
} from "./minioService.js";
import { ensureMinioReady } from "./lazyInit.js";
import { copyVerifiedSqlcipherSnapshot, withVerifiedSqlcipherSnapshot } from "./safetyService.js";

/**
 * 스냅샷 이름을 검증한다. (SSH 명령 주입 방지)
 * 허용: 영문, 숫자, 하이픈, 언더스코어, 마침표만 가능
 */
function validateSnapshotName(name: string): string {
  if (!/^[a-zA-Z0-9_\-]+\.db$/.test(name)) {
    throw new Error(`유효하지 않은 스냅샷 이름입니다: ${name}`);
  }
  return name;
}

/** Qdrant 스냅샷 응답 타입 */
interface SnapshotInfo {
  name: string;
  creation_time: string;
  size: number;
}

/**
 * 타임아웃이 있는 fetch. bare fetch 는 무응답 서버에서 무한 hang 하므로,
 * 호스트 메모리 압박으로 Qdrant(Docker) 가 순간 연결을 못 받을 때 백업이 이벤트 루프를
 * 장시간 점유 → daemon heartbeat stale → watchdog 재시작을 유발했던 이슈를 막는다.
 *
 * @param timeoutMs 미지정 시 config.qdrant.timeoutMs (연결 지연 대비). 대용량 스냅샷
 *                  다운로드는 호출부에서 config.backup.opTimeoutMs 를 명시한다.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs: number = config.qdrant.timeoutMs,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Qdrant 컬렉션의 스냅샷을 생성한다.
 * POST /collections/{name}/snapshots API를 호출한다.
 *
 * @returns 생성된 스냅샷 정보
 */
export async function createSnapshot(): Promise<SnapshotInfo> {
  const url = `${config.qdrant.url}/collections/${config.qdrant.collectionName}/snapshots`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.qdrant.apiKey) {
    headers["api-key"] = config.qdrant.apiKey;
  }

  const response = await fetchWithTimeout(url, {
    method: "POST",
    headers,
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`스냅샷 생성 실패 (HTTP ${response.status}): ${body}`);
  }

  const data = (await response.json()) as { result: SnapshotInfo };
  info(`스냅샷 생성 완료: ${data.result.name}`);
  return data.result;
}

/**
 * Qdrant 컬렉션의 스냅샷 목록을 조회한다.
 *
 * @returns 스냅샷 목록
 */
export async function listSnapshots(): Promise<SnapshotInfo[]> {
  const url = `${config.qdrant.url}/collections/${config.qdrant.collectionName}/snapshots`;

  const headers: Record<string, string> = {};
  if (config.qdrant.apiKey) {
    headers["api-key"] = config.qdrant.apiKey;
  }

  const response = await fetchWithTimeout(url, { headers });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`스냅샷 목록 조회 실패 (HTTP ${response.status}): ${body}`);
  }

  const data = (await response.json()) as { result: SnapshotInfo[] };
  return data.result;
}

/**
 * 스냅샷을 NAS 경로로 스트리밍 복사한다.
 * NAS_BACKUP_PATH 환경변수가 설정되어 있어야 한다.
 *
 * 기존 구현은 스냅샷 전체를 arrayBuffer() 로 RAM 에 통째로 올린 뒤 파일에 기록했는데,
 * 호스트 메모리 압박 시 이 스파이크가 swap storm → daemon 정지 → watchdog 재시작의
 * 방아쇠가 됐다. 이제 response.body 를 디스크로 직접 흘려보내 메모리 사용을 상수로 유지한다.
 *
 * @param snapshotName - 복사할 스냅샷 이름
 * @returns 복사된 파일 경로
 */
export async function copySnapshotToNas(snapshotName: string): Promise<string> {
  const nasPath = config.backup.nasPath;
  if (!nasPath) {
    throw new Error("NAS 백업 경로가 설정되지 않았습니다 (NAS_BACKUP_PATH 환경변수)");
  }

  const url = `${config.qdrant.url}/collections/${config.qdrant.collectionName}/snapshots/${snapshotName}`;
  const headers: Record<string, string> = {};
  if (config.qdrant.apiKey) {
    headers["api-key"] = config.qdrant.apiKey;
  }

  const destPath = join(nasPath, snapshotName);
  const stagingPath = join(tmpdir(), `zime-memory-snapshot-${randomUUID()}.tmp`);

  try {
    await downloadFileWithCurl({
      url,
      destinationPath: stagingPath,
      timeoutMs: config.backup.opTimeoutMs,
      headers,
      curlPath:
        process.env.ZIME_CURL_PATH ||
        (process.platform === "darwin" ? "/usr/bin/curl" : "curl"),
    });
    const copied = await copyFileWithProcess({
      sourcePath: stagingPath,
      destinationPath: destPath,
      timeoutMs: config.backup.opTimeoutMs,
      mode: 0o600,
    });
    info(`스냅샷 NAS 복사 완료: ${destPath} (${copied.bytes} bytes)`);
    return destPath;
  } finally {
    await unlink(stagingPath).catch(() => undefined);
  }
}

// ─────────────────────────────────────────────
// 통합 백업 (Qdrant + MinIO + SQLCipher)
// ─────────────────────────────────────────────

/**
 * Phase 2 — jobQueue 의 완료 dedup 마커(jobs-completed.sqlite)를 NAS 에 복사한다.
 * 인플라이트 큐(jobs.log / jobs-index.json) 는 daemon catch-up 으로 처리되므로 백업 대상에서 제외.
 *
 * @returns 복사된 파일 경로 + 크기, 원본 파일 부재 시 null
 */
export async function backupJobQueueMarker(): Promise<{ backupPath: string; size: number } | null> {
  const nasPath = config.backup.nasPath;
  if (!nasPath) return null;
  const queueDir = config.asyncSync.queueDir;
  const markerPath = join(queueDir, "jobs-completed.sqlite");
  if (!existsSync(markerPath)) return null;

  const queueBackupDir = join(nasPath, "queue");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const destPath = join(queueBackupDir, `jobs-completed_${timestamp}.sqlite`);
  const copied = await copyFileWithProcess({
    sourcePath: markerPath,
    destinationPath: destPath,
    timeoutMs: config.backup.opTimeoutMs,
    mode: 0o600,
  });
  info(`[BACKUP] jobs-completed.sqlite 복사 완료: ${destPath} (${copied.bytes} bytes)`);
  return { backupPath: destPath, size: copied.bytes };
}

/**
 * SQLCipher DB를 NAS에 타임스탬프 포함하여 백업한다.
 * main 파일 복사 대신 WAL 커밋까지 포함한 검증 스냅샷(VACUUM INTO + 같은 키 integrity_check)을 복사한다 (D5).
 * 검증·복사가 실패하면 throw 해 통합 백업 오류로 집계된다("오류 0건" 오보 방지).
 * @returns 복사된 파일 경로
 */
export async function backupSqlcipher(): Promise<{
  backupPath: string;
  size: number;
}> {
  const nasPath = config.backup.nasPath;
  if (!nasPath) {
    throw new Error("NAS 백업 경로가 설정되지 않았습니다 (NAS_BACKUP_PATH 환경변수)");
  }

  const dbPath = config.sqlcipher.dbPath;
  if (!existsSync(dbPath)) {
    throw new Error(`SQLCipher DB 파일이 존재하지 않습니다: ${dbPath}`);
  }

  const sqlcipherDir = join(nasPath, "sqlcipher");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const destPath = join(sqlcipherDir, `secrets_${timestamp}.db`);

  const copied = await copyVerifiedSqlcipherSnapshot(destPath);

  info(`SQLCipher 백업 완료: ${destPath} (${copied.bytes} bytes, 검증 ${copied.rowCount}행)`);
  return { backupPath: destPath, size: copied.bytes };
}

/**
 * MinIO 버킷 내용을 NAS 경로로 증분 동기화한다.
 * NAS에 없는 파일만 다운로드하여 복사한다.
 * @returns 동기화된 파일 수
 */
export async function syncMinioToNas(): Promise<{
  imagesSynced: number;
  filesSynced: number;
}> {
  const nasPath = config.backup.nasPath;
  if (!nasPath) {
    throw new Error("NAS 백업 경로가 설정되지 않았습니다 (NAS_BACKUP_PATH 환경변수)");
  }

  /* 단발 CLI/백업 프로세스는 daemon bootstrap을 거치지 않으므로 여기서 lazy-init 한다. */
  await ensureMinioReady();

  let imagesSynced = 0;
  let filesSynced = 0;

  for (const store of ["images", "files"] as const) {
    const bucket = resolveBucket(store);
    const storeDir = join(nasPath, "minio", store);

    const objects = await listObjects(bucket, undefined, 10000);

    for (const obj of objects) {
      const destPath = join(storeDir, obj.key);
      const metadataTimeoutMs = Math.min(config.backup.opTimeoutMs, 10_000);
      if (await pathExistsWithProcess(destPath, metadataTimeoutMs)) continue;

      const buffer = await downloadObject(bucket, obj.key);
      await copyBufferWithProcess(buffer, {
        destinationPath: destPath,
        timeoutMs: config.backup.opTimeoutMs,
        mode: 0o600,
      });

      if (store === "images") imagesSynced++;
      else filesSynced++;
    }
  }

  info(`MinIO→NAS 동기화 완료: 이미지 ${imagesSynced}건, 파일 ${filesSynced}건`);
  return { imagesSynced, filesSynced };
}

/** 통합 백업 결과 타입 */
export interface UnifiedBackupResult {
  qdrant?: { snapshotName: string; size: number };
  minio?: { imagesSynced: number; filesSynced: number };
  sqlcipher?: { backupPath: string; size: number };
  errors: string[];
}

/**
 * 모든 스토어를 통합 백업한다.
 * Qdrant 스냅샷 + MinIO→NAS 동기화 + SQLCipher 파일 복사.
 * 각각 독립 실행하여 하나가 실패해도 나머지는 계속 진행한다.
 */
export async function createUnifiedBackup(): Promise<UnifiedBackupResult> {
  const result: UnifiedBackupResult = { errors: [] };
  let nasReady = false;

  if (config.backup.nasPath) {
    try {
      await waitForWritableDirectoryWithProcess(
        config.backup.nasPath,
        config.backup.opTimeoutMs,
      );
      nasReady = true;
    } catch (err) {
      const msg = `NAS 백업 볼륨 준비 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(msg);
      result.errors.push(msg);
    }
  }

  /* 1. Qdrant 스냅샷 */
  try {
    const snapshot = await createSnapshot();
    result.qdrant = { snapshotName: snapshot.name, size: snapshot.size };
    if (config.backup.nasPath && nasReady) {
      await copySnapshotToNas(snapshot.name);
    }
  } catch (err) {
    const msg = `Qdrant 백업 실패: ${err instanceof Error ? err.message : String(err)}`;
    logError(msg);
    result.errors.push(msg);
  }

  /* 2. MinIO→NAS 동기화 */
  if (config.backup.nasPath && nasReady) {
    try {
      result.minio = await syncMinioToNas();
    } catch (err) {
      const msg = `MinIO 동기화 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(msg);
      result.errors.push(msg);
    }
  }

  /* 3. SQLCipher 백업 */
  if (config.sqlcipher.encryptionKey && config.backup.nasPath && nasReady) {
    try {
      result.sqlcipher = await backupSqlcipher();
    } catch (err) {
      const msg = `SQLCipher 백업 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(msg);
      result.errors.push(msg);
    }
  }

  /* 3.5. Phase 2 — jobQueue 완료 dedup 마커 백업 (best-effort) */
  if (config.backup.nasPath && nasReady) {
    try {
      await backupJobQueueMarker();
    } catch (err) {
      const msg = `jobQueue marker 백업 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(msg);
      result.errors.push(msg);
    }
  }

  /* 4. 오래된 백업 프루닝 */
  try {
    await pruneQdrantSnapshots(config.backup.maxQdrantSnapshots);
  } catch (err) {
    const msg = `Qdrant 스냅샷 프루닝 실패: ${err instanceof Error ? err.message : String(err)}`;
    logError(msg);
    result.errors.push(msg);
  }

  if (config.backup.nasPath && nasReady) {
    try {
      await pruneNasBackups(config.backup.nasPath, config.backup.maxNasBackups);
      const sqlcipherDir = join(config.backup.nasPath, "sqlcipher");
      await pruneNasBackups(sqlcipherDir, config.backup.maxNasBackups);
    } catch (err) {
      const msg = `NAS 백업 프루닝 실패: ${err instanceof Error ? err.message : String(err)}`;
      logError(msg);
      result.errors.push(msg);
    }
  }

  info(`통합 백업 완료 (오류 ${result.errors.length}건)`);
  return result;
}

// ─────────────────────────────────────────────
// 백업 프루닝 (Qdrant 스냅샷 + NAS 파일)
// ─────────────────────────────────────────────

/**
 * Qdrant 스냅샷을 삭제한다.
 * DELETE /collections/{name}/snapshots/{snapshot_name} API를 호출한다.
 */
async function deleteSnapshot(snapshotName: string): Promise<void> {
  const url = `${config.qdrant.url}/collections/${config.qdrant.collectionName}/snapshots/${snapshotName}`;

  const headers: Record<string, string> = {};
  if (config.qdrant.apiKey) {
    headers["api-key"] = config.qdrant.apiKey;
  }

  const response = await fetchWithTimeout(url, { method: "DELETE", headers });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`스냅샷 삭제 실패 (HTTP ${response.status}): ${body}`);
  }

  info(`[PRUNE] Qdrant 스냅샷 삭제: ${snapshotName}`);
}

/**
 * Qdrant 스냅샷을 최근 maxCount개만 유지하고 나머지를 삭제한다.
 * @param maxCount - 유지할 최대 스냅샷 수
 * @returns 삭제된 스냅샷 수
 */
export async function pruneQdrantSnapshots(maxCount: number): Promise<number> {
  const snapshots = await listSnapshots();
  if (snapshots.length <= maxCount) return 0;

  /* 생성 시간 내림차순 정렬 후 초과분 삭제 */
  const sorted = snapshots.sort(
    (a, b) => new Date(b.creation_time).getTime() - new Date(a.creation_time).getTime()
  );
  const toDelete = sorted.slice(maxCount);

  let deleted = 0;
  for (const snap of toDelete) {
    try {
      await deleteSnapshot(snap.name);
      deleted++;
    } catch (err) {
      logError(`[PRUNE] 스냅샷 삭제 실패 (${snap.name}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (deleted > 0) {
    info(`[PRUNE] Qdrant 스냅샷 ${deleted}개 삭제 (${snapshots.length}→${snapshots.length - deleted}개)`);
  }
  return deleted;
}

/**
 * NAS 백업 디렉토리에서 오래된 파일을 정리한다. 최근 maxCount개만 유지.
 * 파일명의 타임스탬프를 기준으로 정렬한다.
 * @param dir - 정리 대상 디렉토리 경로
 * @param maxCount - 유지할 최대 파일 수
 * @returns 삭제된 파일 수
 */
export async function pruneNasBackups(dir: string, maxCount: number): Promise<number> {
  const metadataTimeoutMs = Math.min(config.backup.opTimeoutMs, 10_000);
  const files = (await listFilesWithProcess(dir, metadataTimeoutMs))
    .map((filePath) => basename(filePath))
    .filter((file) => !file.startsWith("."))
    .sort()
    .reverse();

  const toDelete = files.slice(maxCount);
  let deleted = 0;

  for (const file of toDelete) {
    const filePath = join(dir, file);
    try {
      await removeFileWithProcess(filePath, metadataTimeoutMs);
      info(`[PRUNE] NAS 백업 삭제: ${file}`);
      deleted++;
    } catch (err) {
      logError(`[PRUNE] NAS 백업 삭제 실패 (${file}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (deleted > 0) {
    info(`[PRUNE] NAS 백업 ${deleted}개 삭제 (${dir})`);
  }
  return deleted;
}

// ─────────────────────────────────────────────
// SSH 원격 백업 (시크릿 2중화)
// ─────────────────────────────────────────────

/** SSH 명령을 Promise로 실행하는 헬퍼 */
function execAsync(
  cmd: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
}

/** SSH 원격 백업 설정 검증 */
function getSshBackupConfig(): { host: string; path: string; maxSnapshots: number } {
  const host = config.sshBackup.host;
  if (!host) {
    throw new Error(
      "SSH 백업 호스트가 설정되지 않았습니다 (SSH_BACKUP_HOST 또는 ZIME_SSH_HOST 환경변수)"
    );
  }
  return {
    host,
    path: config.sshBackup.path,
    maxSnapshots: config.sshBackup.maxSnapshots,
  };
}

/** 원격 백업 결과 타입 */
export interface RemoteBackupResult {
  host: string;
  path: string;
  snapshotName: string;
  dbSize: number;
  safetyBackupsSynced: boolean;
  snapshotsPruned: number;
}

/** 원격 백업 상태 타입 */
export interface RemoteBackupStatus {
  host: string;
  path: string;
  latestSnapshot: string | null;
  snapshotCount: number;
  safetyBackupCount: number;
  currentDbSize: string | null;
  totalSize: string | null;
}

/** 원격 스냅샷 정보 타입 */
export interface RemoteSnapshot {
  name: string;
  size: string;
}

/**
 * SSH를 통해 시크릿 데이터를 원격 호스트에 백업한다.
 * rsync로 검증된 secrets.db 스냅샷과 safety-backups를 전송하고 타임스탬프 스냅샷을 생성한다.
 * `.env`(ZIME_ENCRYPTION_KEY 포함)는 보내지 않고, 옛 빌드가 올려 둔 원격 `current/.env` 는 전송 전에 지운다 —
 * 암호문과 키를 같은 원격지에 두면 백업지 1곳 유출로 복호화까지 가능해진다
 * (S1·RF3, scripts/ssh-backup.sh 의 2026-06-11 P0-2 조치와 같은 정책). 지우지 못하면 어떤 전송도 없이 백업을 실패로 끝낸다.
 * 검증 스냅샷(current/)이 실패해도 safety-backups 는 새 파일만 추가(--ignore-existing, --delete 없음)로 보낸 뒤
 * 부분 실패로 throw 한다 (RF12). 그 추가 동기화까지 실패하면 두 원인을 한 오류에 함께 담는다.
 */
export async function backupToRemote(): Promise<RemoteBackupResult> {
  const { host, path: remotePath, maxSnapshots } = getSshBackupConfig();
  const dbPath = config.sqlcipher.dbPath;
  const safetyDir = config.backup.safetyBackupDir;

  // 1. SSH 연결 확인
  try {
    await execAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", host, "echo ok"]);
  } catch {
    throw new Error(`SSH 연결 실패: ${host}`);
  }

  // 2. secrets.db 존재 확인
  if (!existsSync(dbPath)) {
    throw new Error(`secrets.db가 존재하지 않습니다: ${dbPath}`);
  }

  // 3. 원격 디렉토리 생성
  await execAsync("ssh", [host, `mkdir -p ${remotePath}/{current,safety-backups,snapshots}`]);

  // 3-1. 옛 빌드가 올린 원격 current/.env 제거 (RF3 — scripts/ssh-backup.sh 와 같은 대상, 멱등).
  //      경로는 위 mkdir·아래 rsync·chmod 와 같은 원격 셸 전개를 따르도록 인용하지 않는다 — 작은따옴표로 감싸면
  //      기본값 `~/zime-memory-backup` 의 `~` 가 전개되지 않아 rm -f 가 없는 경로를 조용히 지나친다. `--` 로 옵션 해석만 막는다.
  //      지우지 못하면 키가 암호문 옆에 계속 남을 수 있으므로 스냅샷을 보내기 전에 백업을 실패로 끝낸다.
  //      병합 규칙(RF3 ↔ RF12): 이 정리는 아래 4 의 try(검증 스냅샷 부분 실패) 앞·밖에 둔다 — 정리 실패는 "부분 실패 후
  //      safety-backups 계속" 보다 우선하며, safety-backups 를 포함해 어떤 전송도 하지 않는다(테스트가 rsync·scp 0건을 고정).
  //      (메시지에 연결 오류 분류 키워드를 넣지 않는다 — 권한 오류가 exit 3 으로 오분류되지 않게)
  try {
    await execAsync("ssh", [host, `rm -f -- ${remotePath}/current/.env`]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    // rm -f 는 파일이 없어도 성공하므로 실패 원인은 권한·읽기 전용 FS·전송 오류다 — 파일이 남았다고 단정하지 않는다
    throw new Error(
      `원격 current/.env 정리 실패로 원격 백업을 중단했습니다 (${host}:${remotePath}/current/.env) — ` +
        `그 파일이 남아 있을 수 있으니 원격에서 직접 확인·삭제하고, 남아 있었다면 그 파일에 있던 키·자격증명의 회전을 검토하세요: ${reason}`,
    );
  }

  // 4. rsync — 검증된 최신 DB 스냅샷만 전송 (SSH 암호화 전송, chmod 600 적용).
  //    .env 는 보내지 않는다 (S1). main 파일 대신 WAL 커밋까지 포함한 VACUUM INTO 스냅샷을 보낸다 (D5) —
  //    스테이징 파일 이름이 secrets.db 라 아래 원격 cp 의 current/secrets.db 와 맞는다.
  //    검증·전송이 실패해도(RF12) 5 의 safety-backups 동기화는 한다 — 다만 로컬 상태가 의심스러운 실행이므로
  //    원격 사본을 지우거나(--delete) 같은 이름을 덮어쓰지 않고 새 파일만 추가(--ignore-existing)하며,
  //    6·7(원격 스냅샷·프루닝) 없이 부분 실패로 throw 한다. 안전백업은 타임스탬프 이름의 불변 파일이다.
  let snapshot: { bytes: number; rowCount: number } | undefined;
  let snapshotError: string | undefined;
  try {
    const sent = await withVerifiedSqlcipherSnapshot(async (snapshotPath, meta) => {
      await execAsync("rsync", ["-az", snapshotPath, `${host}:${remotePath}/current/`]);
      return meta;
    });
    await execAsync("ssh", [host, `chmod 600 ${remotePath}/current/*`]);
    snapshot = sent; // chmod 까지 끝나야 이 단계 성공 — 실패하면 아래 부분 실패 경로로 간다
    info(`[SSH-BACKUP] current/ 동기화 완료 (${host}:${remotePath})`);
  } catch (err) {
    snapshotError = err instanceof Error ? err.message : String(err);
    logError(`[SSH-BACKUP] current/ 검증 스냅샷 단계 실패 — safety-backups 는 새 파일만 추가합니다: ${snapshotError}`);
  }

  // 5. safety-backups 동기화
  let safetyBackupsSynced = false;
  if (existsSync(safetyDir)) {
    try {
      await execAsync("rsync", [
        "-az", ...(snapshot ? ["--delete"] : ["--ignore-existing"]),
        `${safetyDir}/`,
        `${host}:${remotePath}/safety-backups/`,
      ]);
    } catch (err) {
      if (snapshot) throw err; // 정상 경로의 동기화 실패는 기존처럼 그대로 던진다
      // 부분 실패 경로에서 이 rsync 까지 실패하면 원래 원인(검증 스냅샷 실패)이 사라지지 않도록 둘 다 담아 던진다 (RF12)
      throw new Error(
        `SSH 원격 백업 부분 실패 — current/ 검증 스냅샷 단계 실패(원격 스냅샷 미생성): ${snapshotError}; ` +
          `safety-backups 추가 동기화도 실패: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    safetyBackupsSynced = true;
    info(`[SSH-BACKUP] safety-backups/ 동기화 완료${snapshot ? "" : " (새 파일만 추가 — --ignore-existing)"}`);
  }
  if (!snapshot) {
    throw new Error(
      `SSH 원격 백업 부분 실패 — current/ 검증 스냅샷 단계 실패(원격 스냅샷 미생성, safety-backups ${
        safetyBackupsSynced ? "추가 동기화됨" : "대상 없음"
      }): ${snapshotError}`,
    );
  }

  // 6. 타임스탬프 스냅샷 생성
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const snapshotName = `secrets_${timestamp}.db`;
  await execAsync("ssh", [
    host,
    `cp ${remotePath}/current/secrets.db ${remotePath}/snapshots/${snapshotName} && chmod 600 ${remotePath}/snapshots/${snapshotName}`,
  ]);
  info(`[SSH-BACKUP] 스냅샷 생성: ${snapshotName}`);

  // 7. 프루닝
  let snapshotsPruned = 0;
  try {
    const { stdout } = await execAsync("ssh", [
      host,
      `cd ${remotePath}/snapshots && ls -1t *.db 2>/dev/null | tail -n +${maxSnapshots + 1} | xargs -r rm -v 2>&1 | wc -l`,
    ]);
    snapshotsPruned = parseInt(stdout.trim(), 10) || 0;
    if (snapshotsPruned > 0) {
      info(`[SSH-BACKUP] 스냅샷 프루닝: ${snapshotsPruned}개 삭제`);
    }
  } catch {
    /* 프루닝 실패는 무시 */
  }

  // 8. DB 크기 — 실제로 보낸 검증 스냅샷 크기
  return {
    host,
    path: remotePath,
    snapshotName,
    dbSize: snapshot.bytes,
    safetyBackupsSynced,
    snapshotsPruned,
  };
}

/**
 * 원격 백업 상태를 조회한다. (스냅샷 수, 최신 백업 시각, 총 용량)
 */
export async function getRemoteBackupStatus(): Promise<RemoteBackupStatus> {
  const { host, path: remotePath } = getSshBackupConfig();

  // SSH 연결 확인
  try {
    await execAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", host, "echo ok"]);
  } catch {
    throw new Error(`SSH 연결 실패: ${host}`);
  }

  // 디렉토리 존재 확인
  try {
    await execAsync("ssh", [host, `[ -d ${remotePath} ]`]);
  } catch {
    return {
      host,
      path: remotePath,
      latestSnapshot: null,
      snapshotCount: 0,
      safetyBackupCount: 0,
      currentDbSize: null,
      totalSize: null,
    };
  }

  // 상태 정보 수집 (단일 SSH 호출로 최적화)
  const { stdout } = await execAsync("ssh", [
    host,
    [
      `echo "===LATEST==="; ls -1t ${remotePath}/snapshots/*.db 2>/dev/null | head -1 | xargs basename 2>/dev/null || echo ""`,
      `echo "===SNAP_COUNT==="; ls -1 ${remotePath}/snapshots/*.db 2>/dev/null | wc -l`,
      `echo "===SAFETY_COUNT==="; ls -1 ${remotePath}/safety-backups/*.db 2>/dev/null | wc -l`,
      `echo "===DB_SIZE==="; ls -lh ${remotePath}/current/secrets.db 2>/dev/null | awk '{print $5}' || echo ""`,
      `echo "===TOTAL_SIZE==="; du -sh ${remotePath} 2>/dev/null | cut -f1 || echo ""`,
    ].join("; "),
  ]);

  const extract = (marker: string): string => {
    const re = new RegExp(`===` + marker + `===\\s*(.*)`, "m");
    return re.exec(stdout)?.[1]?.trim() || "";
  };

  return {
    host,
    path: remotePath,
    latestSnapshot: extract("LATEST") || null,
    snapshotCount: parseInt(extract("SNAP_COUNT"), 10) || 0,
    safetyBackupCount: parseInt(extract("SAFETY_COUNT"), 10) || 0,
    currentDbSize: extract("DB_SIZE") || null,
    totalSize: extract("TOTAL_SIZE") || null,
  };
}

/**
 * 원격 스냅샷 목록을 조회한다.
 */
export async function listRemoteSnapshots(): Promise<RemoteSnapshot[]> {
  const { host, path: remotePath } = getSshBackupConfig();

  try {
    await execAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", host, "echo ok"]);
  } catch {
    throw new Error(`SSH 연결 실패: ${host}`);
  }

  const { stdout } = await execAsync("ssh", [
    host,
    `ls -lhS ${remotePath}/snapshots/*.db 2>/dev/null | awk '{print $NF, $5}' | sed 's|.*/||'`,
  ]);

  if (!stdout.trim()) return [];

  return stdout
    .trim()
    .split("\n")
    .map((line) => {
      const [name, size] = line.trim().split(/\s+/);
      return { name, size: size || "unknown" };
    })
    .filter((s) => s.name);
}

/**
 * 원격 스냅샷을 로컬로 복원한다 (G7·G4-R1·RF6).
 * 원격 스냅샷을 라이브 DB 위로 바로 받지 않는다 — 0700 임시 디렉터리로 전체 전송(`rsync -I`: 크기·mtime 이 같아도
 * 건너뛰지 않음)한 뒤, memory_restore 와 같은 복원 세션(restoreSqlcipherFromFile)이 원본 검증·다른 연결 거부·
 * 복원 전 검증 스냅샷(secrets_pre-remote-restore_<ts>.db)·WAL 정리·원자 교체·사후 검증을 한다.
 * 예전 구현은 main 원본 복사로 복원 전 백업을 만들고(WAL 커밋 누락) rsync 로 dbPath 를 직접 덮어써 stale -wal 을 남겼다.
 */
export async function restoreFromRemote(snapshotName: string): Promise<{
  restoredFrom: string;
  localBackup: string | null;
  size: number;
}> {
  validateSnapshotName(snapshotName);
  const { host, path: remotePath } = getSshBackupConfig();

  // SSH 연결 확인
  try {
    await execAsync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", host, "echo ok"]);
  } catch {
    throw new Error(`SSH 연결 실패: ${host}`);
  }

  // 원격 스냅샷 존재 확인
  try {
    await execAsync("ssh", [host, `[ -f ${remotePath}/snapshots/${snapshotName} ]`]);
  } catch {
    throw new Error(`원격 스냅샷을 찾을 수 없습니다: ${snapshotName}`);
  }

  // 원격 스냅샷 → 0700 스테이징 (라이브 DB 는 복원 세션만 바꾼다)
  const stagingDir = await mkdtemp(join(tmpdir(), "zime-remote-restore-"));
  try {
    const stagedSource = join(stagingDir, snapshotName);
    await execAsync("rsync", ["-azI", `${host}:${remotePath}/snapshots/${snapshotName}`, stagedSource]);
    /* 동적 import — 상단 import 줄 번호(scripts/smoke-extended.sh 의 backupService.ts 앵커)를 유지한다 */
    const { restoreSqlcipherFromFile } = await import("./sqlcipherRestore.js");
    const result = await restoreSqlcipherFromFile(stagedSource, { backupReason: "pre-remote-restore" });
    const fileInfo = await stat(config.sqlcipher.dbPath);
    info(`[SSH-BACKUP] 원격 스냅샷 복원 완료: ${snapshotName} (${fileInfo.size} bytes, ${result.rowCount}행)`);
    return {
      restoredFrom: snapshotName,
      localBackup: result.preRestoreBackup,
      size: fileInfo.size,
    };
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}
