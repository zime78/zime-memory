/**
 * 데이터 안전 서비스
 * 삭제/대량 변경 전 자동 백업, 워터마크 무결성 검증을 담당한다.
 * NAS 설정 없이도 config.backup.safetyBackupDir에 로컬 백업을 유지한다.
 */

import { mkdir, mkdtemp, readdir, rm, stat, unlink, writeFile } from "fs/promises";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, join, dirname } from "path";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";
import { config } from "../config.js";
import { copyFileWithProcess, pathExistsWithProcess } from "./filesystemCopier.js";
import { snapshotSqlcipherVerified } from "./sqlcipherService.js";
import { info, warn, error as logError } from "../utils/logger.js";

/** 프로젝트 루트의 data/ 디렉토리 (절대경로 — CWD 무관) */
const DATA_DIR = dirname(config.sqlcipher.dbPath);
/** 로컬 안전 백업 디렉토리 (운영 소스/NAS 볼륨과 분리된 절대경로) */
const LOCAL_BACKUP_DIR = config.backup.safetyBackupDir;
/** 최대 로컬 백업 보관 수 */
const MAX_LOCAL_BACKUPS = 20;

/**
 * 안전백업 디렉터리를 기동 시 준비한다 (N2).
 * 없으면 mkdir -p(새로 만드는 디렉터리는 0700)로 만들고, 실제 파일 생성·삭제 probe 로 쓰기 가능 여부를 확인한다.
 * 쓸 수 없으면 기동을 막지 않고 ERROR 로그를 크게 남긴 뒤 false 를 돌려준다 — 이 상태에서는 시크릿 삭제·복원 전
 * 안전백업이 실패한다. 컨테이너는 compose 가 /app/data bind mount 안 서비스별 경로를 주므로 쓰기층에 쌓이지 않는다.
 *
 * @param dir - 준비할 디렉터리 (기본: config.backup.safetyBackupDir)
 * @returns 쓰기 가능하면 true
 */
export async function ensureSafetyBackupDir(dir: string = LOCAL_BACKUP_DIR): Promise<boolean> {
  const probePath = join(dir, `.zime-write-probe-${process.pid}-${randomUUID()}`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(probePath, "", { flag: "wx", mode: 0o600 });
    await unlink(probePath);
    return true;
  } catch (err) {
    await unlink(probePath).catch(() => undefined);
    logError(
      `[SAFETY] 안전백업 디렉터리를 쓸 수 없습니다 — 시크릿 삭제·복원 전 안전백업이 실패합니다: ${dir} ` +
        `(${err instanceof Error ? err.message : String(err)})`,
    );
    return false;
  }
}

/**
 * 검증된 SQLCipher 스냅샷을 0700 임시 디렉터리에 만들어 콜백에 넘기고, 끝나면 임시 디렉터리를 지운다 (D5).
 * 안전백업·NAS·SSH 원격 백업 모두 이 경로로만 SQLCipher 를 백업한다 — main 파일 직접 복사는 WAL 커밋을 잃는다.
 * 스테이징은 로컬 tmpdir 이라 동기 VACUUM INTO 가 외장 볼륨 지연에 묶이지 않고, 목적지 반영은 호출자가
 * timeout 가능한 OS child(cp·rsync)로 한다. 이 프로세스에 키 연결이 없으면 read-write 연결을 lazy-init 하지 않고
 * 읽기 전용 연결만 잠깐 연다(snapshotSqlcipherVerified). 키가 없거나 틀리면 백업 실패로 throw 한다.
 *
 * @param fn - (스냅샷 경로, 크기·행 수) 를 받아 목적지로 옮기는 콜백
 * @returns 콜백 결과
 */
export async function withVerifiedSqlcipherSnapshot<T>(
  fn: (snapshotPath: string, meta: { bytes: number; rowCount: number }) => Promise<T>,
): Promise<T> {
  const stagingDir = await mkdtemp(join(tmpdir(), "zime-sqlcipher-snapshot-"));
  try {
    const snapshotPath = join(stagingDir, "secrets.db");
    const meta = snapshotSqlcipherVerified(snapshotPath);
    return await fn(snapshotPath, meta);
  } finally {
    await rm(stagingDir, { recursive: true, force: true });
  }
}

/**
 * 검증된 SQLCipher 스냅샷을 destPath 로 복사한다 (0600, timeout 가능한 OS child 복사).
 * 목적지 크기가 검증된 스냅샷과 다르면 실패로 본다 — 외장·NAS 파일을 이 프로세스에서 직접 열지 않고
 * 전송 무결성을 확인하기 위함이다. 대조는 copier 가 rename 전에 한다(expectedBytes, RF13): 불일치 사본은
 * 정상 이름으로 남지 않아 restore 후보·prune 개수에 섞이지 않고, 같은 이름의 기존 파일도 덮어쓰지 않는다.
 *
 * @param destPath - 백업 파일 절대경로
 * @returns 목적지 크기(bytes)와 검증된 secrets 행 수
 */
export async function copyVerifiedSqlcipherSnapshot(
  destPath: string,
): Promise<{ bytes: number; rowCount: number }> {
  return withVerifiedSqlcipherSnapshot(async (snapshotPath, meta) => {
    const copied = await copyFileWithProcess({
      sourcePath: snapshotPath,
      destinationPath: destPath,
      timeoutMs: config.backup.opTimeoutMs,
      mode: 0o600,
      expectedBytes: meta.bytes,
    });
    return { bytes: copied.bytes, rowCount: meta.rowCount };
  });
}

/**
 * SQLCipher DB의 로컬 안전 복사본을 생성한다.
 * NAS 설정과 무관하게 항상 config.backup.safetyBackupDir에 저장한다.
 * main 파일 복사 대신 WAL 커밋까지 포함한 검증 스냅샷을 쓴다 (D5).
 * 디렉터리가 없으면(기동 뒤 삭제 포함) 기동 준비(ensureSafetyBackupDir)와 같은 0700 으로 만든다 (RF18).
 * @param reason - 백업 사유 (예: "pre-delete", "auto-scheduled")
 * @returns 백업 파일 경로
 */
export async function localBackupSqlcipher(reason: string): Promise<string> {
  if (!existsSync(LOCAL_BACKUP_DIR)) {
    await mkdir(LOCAL_BACKUP_DIR, { recursive: true, mode: 0o700 });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const destPath = join(LOCAL_BACKUP_DIR, `secrets_${reason}_${timestamp}.db`);

  const { rowCount } = await copyVerifiedSqlcipherSnapshot(destPath);
  info(`[SAFETY] SQLCipher 로컬 백업: ${destPath} (사유: ${reason}, 검증 ${rowCount}행)`);

  await pruneLocalBackups("secrets_");
  return destPath;
}

/**
 * Qdrant 스냅샷을 생성한다.
 * backupService.createSnapshot()을 래핑하여 사유를 로깅한다.
 * @param reason - 백업 사유
 * @returns 스냅샷 이름
 */
export async function localBackupQdrant(reason: string): Promise<string> {
  const { createSnapshot } = await import("./backupService.js");
  const snapshot = await createSnapshot();
  info(`[SAFETY] Qdrant 스냅샷: ${snapshot.name} (사유: ${reason})`);
  return snapshot.name;
}

/** 워터마크 무결성 검증 옵션 */
interface WatermarkValidateOptions {
  /** 워터마크 파일 경로 */
  watermarkPath: string;
  /** 워터마크 JSON의 카운트 키 (예: "rowCount" 또는 "pointsCount") */
  countKey: string;
  /** 서비스 라벨 (로그 출력용, 예: "Qdrant" 또는 "SQLCipher") */
  label: string;
  /** 현재 카운트 값 */
  currentCount: number;
}

/**
 * 워터마크 기반 무결성을 검증한다.
 * 워터마크 파일의 이전 카운트와 현재 카운트를 비교하여 급감/초기화 여부를 감지한다.
 * @returns 검증 결과 (ok=false이면 warning 메시지 포함)
 */
function validateWatermark(opts: WatermarkValidateOptions): {
  ok: boolean;
  warning?: string;
  previousCount: number;
  currentCount: number;
} {
  const { watermarkPath, countKey, label, currentCount } = opts;

  if (existsSync(watermarkPath)) {
    try {
      const watermark = JSON.parse(readFileSync(watermarkPath, "utf-8"));
      const previousCount = (watermark[countKey] as number) ?? 0;

      if (previousCount > 0 && currentCount === 0) {
        return {
          ok: false,
          warning: `CRITICAL: ${label}이(가) 비어있습니다! 이전 ${previousCount}건 → 현재 0건. 재생성된 것 같습니다. 백업에서 복원이 필요합니다.`,
          previousCount,
          currentCount,
        };
      }

      if (previousCount > 5 && currentCount < previousCount * 0.5) {
        return {
          ok: false,
          warning: `WARNING: ${label} 건수가 급감했습니다 (${previousCount}건 → ${currentCount}건). 데이터 손실 가능성을 확인하세요.`,
          previousCount,
          currentCount,
        };
      }
    } catch {
      // 워터마크 파일 파싱 실패 시 무시 — 새로 생성
    }
  }

  // 워터마크가 없을 때 0건이면 경고
  if (currentCount === 0) {
    warn(`[INTEGRITY] ${label} 워터마크 없음 + 0건. 신규 설치인지 확인하세요.`);
  }

  return { ok: true, previousCount: currentCount, currentCount };
}

/** 워터마크 갱신 옵션 */
interface WatermarkUpdateOptions {
  /** 워터마크 파일 경로 */
  watermarkPath: string;
  /** 워터마크 JSON의 카운트 키 (예: "rowCount" 또는 "pointsCount") */
  countKey: string;
  /** 현재 카운트 값 */
  count: number;
  /** 워터마크 JSON에 추가로 기록할 메타 필드 */
  meta: Record<string, string>;
}

/**
 * 워터마크 파일을 갱신한다.
 * 성공적인 저장/삭제 후 호출하여 최신 카운트를 기록한다.
 */
function updateWatermark(opts: WatermarkUpdateOptions): void {
  const { watermarkPath, countKey, count, meta } = opts;
  const dir = dirname(watermarkPath);
  if (!existsSync(dir)) {
    return; // 대상 디렉토리가 없으면 건너뜀
  }
  try {
    writeFileSync(
      watermarkPath,
      JSON.stringify({ [countKey]: count, updatedAt: new Date().toISOString(), ...meta }),
    );
  } catch {
    // 워터마크 쓰기 실패는 치명적이지 않음
  }
}

/**
 * SQLCipher DB의 무결성을 검증한다.
 * 워터마크 파일과 실제 row count를 비교하여 silent recreation을 감지한다.
 * @param currentCount - 현재 secrets 테이블 행 수
 * @returns 검증 결과
 */
export function validateSqlcipherIntegrity(currentCount: number): {
  ok: boolean;
  warning?: string;
  previousCount: number;
  currentCount: number;
} {
  const watermarkPath = join(dirname(config.sqlcipher.dbPath), ".secrets-watermark.json");
  const result = validateWatermark({
    watermarkPath,
    countKey: "rowCount",
    label: "SQLCipher secrets DB",
    currentCount,
  });

  if (result.ok) {
    updateSqlcipherWatermark(currentCount);
  }

  return result;
}

/**
 * SQLCipher 워터마크를 갱신한다.
 * 성공적인 저장/삭제 후 호출하여 최신 상태를 기록한다.
 */
export function updateSqlcipherWatermark(rowCount: number): void {
  const watermarkPath = join(dirname(config.sqlcipher.dbPath), ".secrets-watermark.json");
  updateWatermark({
    watermarkPath,
    countKey: "rowCount",
    count: rowCount,
    meta: { dbPath: config.sqlcipher.dbPath },
  });
}

/**
 * Qdrant 컬렉션의 무결성을 검증한다.
 * 워터마크와 비교하여 컬렉션이 silent recreation 되었는지 감지한다.
 * @param currentCount - 현재 포인트 수
 * @returns 검증 결과
 */
export function validateQdrantIntegrity(currentCount: number): {
  ok: boolean;
  warning?: string;
  previousCount: number;
  currentCount: number;
} {
  const watermarkPath = join(DATA_DIR, ".qdrant-watermark.json");
  const result = validateWatermark({
    watermarkPath,
    countKey: "pointsCount",
    label: "Qdrant 컬렉션",
    currentCount,
  });

  if (result.ok) {
    updateQdrantWatermark(currentCount);
  }

  return result;
}

/**
 * Qdrant 워터마크를 갱신한다.
 */
export function updateQdrantWatermark(pointsCount: number): void {
  const watermarkPath = join(DATA_DIR, ".qdrant-watermark.json");
  updateWatermark({
    watermarkPath,
    countKey: "pointsCount",
    count: pointsCount,
    meta: { collectionName: config.qdrant.collectionName },
  });
}

/**
 * 사용 가능한 로컬 백업 목록을 반환한다.
 * @returns 백업 파일 목록 (최신순)
 */
export async function listLocalBackups(): Promise<Array<{
  filename: string;
  path: string;
  size: number;
  createdAt: string;
}>> {
  if (!existsSync(LOCAL_BACKUP_DIR)) return [];

  const { stat } = await import("fs/promises");
  const files = await readdir(LOCAL_BACKUP_DIR);
  const backups = [];

  for (const file of files.filter(f => f.endsWith(".db"))) {
    const filePath = join(LOCAL_BACKUP_DIR, file);
    const fileStat = await stat(filePath);
    backups.push({
      filename: file,
      path: filePath,
      size: fileStat.size,
      createdAt: fileStat.mtime.toISOString(),
    });
  }

  return backups.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * 오래된 로컬 백업을 정리한다. 최근 MAX_LOCAL_BACKUPS개만 유지.
 */
async function pruneLocalBackups(prefix: string): Promise<void> {
  if (!existsSync(LOCAL_BACKUP_DIR)) return;

  const filenames = (await readdir(LOCAL_BACKUP_DIR)).filter((file) => file.startsWith(prefix));
  const files = await Promise.all(
    filenames.map(async (filename) => ({
      filename,
      mtimeMs: (await stat(join(LOCAL_BACKUP_DIR, filename))).mtimeMs,
    })),
  );
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.filename.localeCompare(a.filename));

  for (const { filename } of files.slice(MAX_LOCAL_BACKUPS)) {
    await unlink(join(LOCAL_BACKUP_DIR, filename));
    info(`[SAFETY] 오래된 백업 삭제: ${filename}`);
  }
}

/**
 * 이미 검증된 SQLCipher 스냅샷 파일을 안전백업 디렉터리에 `secrets_<reason>_<ts>.db` 로 보관한다 (G7).
 * 복원 세션처럼 배타 연결로 직접 VACUUM INTO 한 스냅샷을 넘겨받는 경로다 — copyVerifiedSqlcipherSnapshot 은 스스로
 * 연결을 열기 때문에 배타 잠금 중에는 쓸 수 없다. 복사는 timeout 가능한 OS child(0600)로 하고, 크기 대조는
 * copyVerifiedSqlcipherSnapshot 과 같이 copier 가 rename 전에 한다(expectedBytes, RF13) — 불일치 사본은 정상 이름으로
 * 한 번도 나타나지 않는다. 같은 이름이 이미 있으면(같은 초에 복원 → 되돌리기) 덮어쓰지 않고 거부한다 — 이름 형식은
 * list-backups·prune 정렬 계약이라 바꾸지 않는다. list-backups 에 보이고 restore-sqlcipher 로 되돌릴 수 있다.
 * 보존 정책(prune, 최근 MAX_LOCAL_BACKUPS 개)은 실행하지 않는다(ARCH-1) — 복원이 자기 원본이나 다른 세대를 지우면
 * 안 된다(가장 오래된 백업으로 복원하면 그 원본이 사라졌고, 복원할 때마다 가장 오래된 세대가 하나씩 줄었다).
 * 그래서 복원 전 스냅샷이 더해져 상한을 잠시 넘을 수 있고, 다음 정기 백업(localBackupSqlcipher)이 오래된 순으로 정리한다.
 *
 * @param snapshotPath - 검증을 마친 스냅샷 파일 (로컬 스테이징)
 * @param meta - 검증 결과 (크기·secrets 행 수)
 * @param reason - 백업 사유 (파일명에 들어간다)
 * @returns 보관한 백업 파일 경로
 */
export async function storeSqlcipherSafetySnapshot(
  snapshotPath: string,
  meta: { bytes: number; rowCount: number },
  reason: string,
): Promise<string> {
  await mkdir(LOCAL_BACKUP_DIR, { recursive: true, mode: 0o700 });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const destPath = join(LOCAL_BACKUP_DIR, `secrets_${reason}_${timestamp}.db`);
  if (await pathExistsWithProcess(destPath, config.backup.opTimeoutMs)) {
    /* 방금 보관한 복원 전 스냅샷(되돌리기 원본일 수 있다)을 mv -f 로 덮어쓰지 않는다 — 교체 전이라 현재 DB 는 그대로다 */
    throw new Error(`안전백업 파일이 이미 있어 덮어쓰지 않습니다(같은 초에 다시 실행): ${basename(destPath)} — 1초 뒤 다시 실행하세요`);
  }
  await copyFileWithProcess({
    sourcePath: snapshotPath,
    destinationPath: destPath,
    timeoutMs: config.backup.opTimeoutMs,
    mode: 0o600,
    expectedBytes: meta.bytes,
  });
  info(`[SAFETY] SQLCipher 로컬 백업: ${destPath} (사유: ${reason}, 검증 ${meta.rowCount}행)`);
  return destPath;
}
