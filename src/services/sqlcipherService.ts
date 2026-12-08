/**
 * SQLCipher 암호화 데이터베이스 서비스
 * API 키, 토큰, 비밀번호 등 민감 정보를 AES-256 전체 DB 암호화로 저장한다.
 * better-sqlite3를 SQLCipher 빌드 플래그로 사용한다.
 */

import Database from "better-sqlite3-multiple-ciphers";
import { randomUUID as uuidv4 } from "node:crypto";
import path from "path";
import fs from "fs";
import { config } from "../config.js";
import { info, error as logError } from "../utils/logger.js";
import type { SecretRow, SecretType } from "../types/index.js";

/** SQLCipher DB 싱글턴 인스턴스 (closeSqlcipher 가 undefined 로 되돌린다 — G7) */
let _db: Database.Database | undefined;

/**
 * SQLCipher DB 인스턴스를 반환한다. 미초기화 시 에러를 throw한다.
 */
export function getDb(): Database.Database {
  if (!_db) throw new Error("SQLCipher DB가 초기화되지 않았습니다");
  return _db;
}

/** SQLCipher DB가 초기화되었는지 확인한다 */
export function isSqlcipherReady(): boolean {
  return _db != null;
}

/**
 * SQLCipher DB를 초기화하고 스키마를 생성한다.
 * ZIME_ENCRYPTION_KEY 환경변수가 설정되어 있어야 한다. 복원 세션(beginSqlcipherRestore) 중에는 즉시 거부한다 (G7).
 */
export async function initSqlcipher(): Promise<void> {
  if (!config.sqlcipher.encryptionKey) {
    throw new Error(
      "secrets store를 사용하려면 ZIME_ENCRYPTION_KEY 환경변수를 설정하세요. " +
        "openssl rand -hex 32 명령으로 키를 생성할 수 있습니다.",
    );
  }
  if (_restoreInProgress) throw new Error("SQLCipher DB 복원이 진행 중입니다 — 복원이 끝난 뒤 다시 시도하세요");
  /* data 디렉토리가 없으면 생성한다 */
  const dbDir = path.dirname(config.sqlcipher.dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }

  const dbInstance = new Database(config.sqlcipher.dbPath);

  /* C1: 암호화 키 hex 형식 검증 — 인젝션 방지 */
  const key = config.sqlcipher.encryptionKey;
  if (!/^[0-9a-fA-F]{32,}$/.test(key)) {
    dbInstance.close();
    throw new Error(
      "ZIME_ENCRYPTION_KEY는 hex 문자열이어야 합니다 (openssl rand -hex 32 로 생성).",
    );
  }

  try {
    /* SQLCipher 권장 hex 키 형식으로 전달 */
    /* 주의: cipher pragma 생략 — DB가 라이브러리 기본 cipher로 생성되었으므로 명시하면 불일치 발생 */
    dbInstance.pragma(`key = "x'${key}'"`);
  } catch (err) {
    /* C3 fix: pragma 실패 시 db를 닫고 싱글턴을 null로 유지하여 isReady false 보장 */
    dbInstance.close();
    throw new Error(`SQLCipher 암호화 초기화 실패: ${err instanceof Error ? err.message : String(err)}`);
  }

  /* 키 검증 + 스키마 생성: 실제 쿼리로 복호화 성공을 확인한 후에만 싱글턴에 할당한다.
   * better-sqlite3-multiple-ciphers는 pragma key가 틀려도 throw하지 않으므로,
   * 실제 DB 조작(WAL, CREATE TABLE)에서 비로소 "file is not a database" 에러가 발생한다.
   * db 할당을 모든 초기화 완료 후로 이동하여 isSqlcipherReady() false positive를 방지한다. */
  try {
    /* WAL 모드 활성화 (성능 향상) */
    dbInstance.pragma("journal_mode = WAL");

    /* 스키마 생성 */
    dbInstance.exec(`
      CREATE TABLE IF NOT EXISTS secrets (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        value       TEXT NOT NULL,
        secret_type TEXT NOT NULL DEFAULT 'api-key',
        service     TEXT,
        tags        TEXT DEFAULT '[]',
        notes       TEXT,
        expires_at  TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_secrets_type ON secrets(secret_type);
      CREATE INDEX IF NOT EXISTS idx_secrets_service ON secrets(service);
      CREATE INDEX IF NOT EXISTS idx_secrets_name ON secrets(name);
      CREATE INDEX IF NOT EXISTS idx_secrets_expires ON secrets(expires_at);
    `);

    /* 스키마 마이그레이션: soft delete 지원 */
    dbInstance.exec(`CREATE TABLE IF NOT EXISTS _schema_version (version INTEGER PRIMARY KEY);`);
    dbInstance.exec(`INSERT OR IGNORE INTO _schema_version VALUES (0);`);

    const versionRow = dbInstance.prepare("SELECT version FROM _schema_version ORDER BY version DESC LIMIT 1").get() as { version: number };
    if (versionRow.version < 1) {
      try {
        dbInstance.exec(`ALTER TABLE secrets ADD COLUMN deleted_at TEXT;`);
      } catch {
        /* 컬럼이 이미 존재하면 무시 */
      }
      try {
        dbInstance.exec(`CREATE INDEX IF NOT EXISTS idx_secrets_deleted ON secrets(deleted_at);`);
      } catch {
        /* 인덱스가 이미 존재하면 무시 */
      }
      dbInstance.exec(`UPDATE _schema_version SET version = 1;`);
      info("SQLCipher 스키마 마이그레이션 v1: soft delete 컬럼 추가");
    }
  } catch (err) {
    /* 키 불일치 또는 DB 손상 — db 싱글턴을 할당하지 않고 닫는다 */
    dbInstance.close();
    throw new Error(
      `SQLCipher DB 접근 실패 (키 불일치 또는 파일 손상): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  /* 모든 초기화 성공 후에만 싱글턴에 할당 — isReady() false positive 완전 방지 */
  _db = dbInstance;
  info("SQLCipher 데이터베이스 초기화 완료");
}

/** DB 행을 SecretRow로 변환한다 */
function rowToSecretRow(row: Record<string, unknown>): SecretRow {
  return {
    id: row.id as string,
    name: row.name as string,
    value: row.value as string,
    secretType: row.secret_type as SecretType,
    service: (row.service as string) || undefined,
    tags: JSON.parse((row.tags as string) || "[]"),
    notes: (row.notes as string) || undefined,
    expiresAt: (row.expires_at as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

/**
 * 시크릿을 저장한다.
 * @returns 생성된 시크릿의 ID
 */
export function saveSecret(args: {
  id?: string;
  name: string;
  value: string;
  secretType: string;
  service?: string;
  tags?: string[];
  notes?: string;
  expiresAt?: string;
}): { id: string } {
  const id = args.id || uuidv4();
  const now = new Date().toISOString();

  const stmt = getDb().prepare(`
    INSERT INTO secrets (id, name, value, secret_type, service, tags, notes, expires_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    args.name,
    args.value,
    args.secretType,
    args.service || null,
    JSON.stringify(args.tags || []),
    args.notes || null,
    args.expiresAt || null,
    now,
    now,
  );

  info(`시크릿 저장됨: ${args.name} (${id})`);
  return { id };
}

/**
 * 이름/서비스/메모에서 키워드로 시크릿을 검색한다.
 * SQL LIKE 패턴 매칭을 사용한다.
 */
export function searchSecrets(args: {
  query?: string;
  secretType?: string;
  service?: string;
  tags?: string[];
  limit?: number;
}): SecretRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (args.query) {
    /* H1: value 검색 제거 — 시크릿 값 노출 방지 */
    /* P1: 쿼리를 단어로 분리하여 매칭 — "n8n API key" → "n8n", "API", "key" 각각 OR 매칭 */
    const words = args.query.split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      const wordConditions = words.map(() =>
        "(name LIKE ? OR service LIKE ? OR notes LIKE ?)"
      );
      conditions.push(`(${wordConditions.join(" OR ")})`);
      for (const word of words) {
        const pattern = `%${word}%`;
        params.push(pattern, pattern, pattern);
      }
    }
  }

  if (args.secretType) {
    conditions.push("secret_type = ?");
    params.push(args.secretType);
  }

  if (args.service) {
    conditions.push("service = ?");
    params.push(args.service);
  }

  if (args.tags && args.tags.length > 0) {
    for (const tag of args.tags) {
      conditions.push("tags LIKE ?");
      /* M6: 태그 내 큰따옴표 이스케이프 — JSON 패턴 매칭 정확도 보장 */
      params.push(`%"${tag.replace(/"/g, '\\"')}"%`);
    }
  }

  /* soft-delete된 항목 제외 */
  conditions.push("deleted_at IS NULL");

  const where = `WHERE ${conditions.join(" AND ")}`;
  const limit = args.limit || 20;

  const stmt = getDb().prepare(
    `SELECT * FROM secrets ${where} ORDER BY updated_at DESC LIMIT ?`,
  );
  params.push(limit);

  const rows = stmt.all(...params) as Record<string, unknown>[];
  return rows.map(rowToSecretRow);
}

/**
 * ID로 시크릿을 조회한다.
 * @returns 시크릿 또는 null
 */
export function getSecret(id: string): SecretRow | null {
  const stmt = getDb().prepare("SELECT * FROM secrets WHERE id = ? AND deleted_at IS NULL");
  const row = stmt.get(id) as Record<string, unknown> | undefined;
  return row ? rowToSecretRow(row) : null;
}

/**
 * 시크릿을 수정한다.
 * @returns 수정 성공 여부
 */
export function updateSecret(args: {
  id: string;
  name?: string;
  value?: string;
  secretType?: string;
  service?: string;
  tags?: string[];
  notes?: string;
  expiresAt?: string;
}): boolean {
  const existing = getSecret(args.id);
  if (!existing) return false;

  const now = new Date().toISOString();

  const stmt = getDb().prepare(`
    UPDATE secrets SET
      name = ?, value = ?, secret_type = ?, service = ?,
      tags = ?, notes = ?, expires_at = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL
  `);

  stmt.run(
    args.name ?? existing.name,
    args.value ?? existing.value,
    args.secretType ?? existing.secretType,
    args.service ?? existing.service ?? null,
    JSON.stringify(args.tags ?? existing.tags),
    args.notes ?? existing.notes ?? null,
    args.expiresAt ?? existing.expiresAt ?? null,
    now,
    args.id,
  );

  info(`시크릿 수정됨: ${args.id}`);
  return true;
}

/**
 * 시크릿을 soft-delete 처리한다.
 * deleted_at에 현재 시각을 기록하고, 실제 데이터는 유지한다.
 * @returns soft-delete 성공 여부
 */
export function deleteSecret(id: string): boolean {
  const now = new Date().toISOString();
  const stmt = getDb().prepare("UPDATE secrets SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL");
  const result = stmt.run(now, id);
  if (result.changes > 0) {
    info(`시크릿 soft-delete 됨: ${id}`);
    return true;
  }
  return false;
}

/**
 * 시크릿을 영구 삭제한다 (hard delete).
 * memory_hard_purge 도구에서 호출되며, 일반 store(Qdrant) 의 hardDeleteMemory 와
 * 거동 일관성을 위해 soft-delete 여부와 관계없이 완전 제거한다.
 * (기존 "deleted_at IS NOT NULL" 조건은 purgeExpiredDeletes 의 보존 정책에서 담당)
 */
export function purgeSecret(id: string): boolean {
  const stmt = getDb().prepare("DELETE FROM secrets WHERE id = ?");
  const result = stmt.run(id);
  if (result.changes > 0) {
    info(`시크릿 영구 삭제됨: ${id}`);
    return true;
  }
  return false;
}

/**
 * soft-delete된 시크릿을 복원한다.
 */
export function restoreSecret(id: string): boolean {
  const stmt = getDb().prepare("UPDATE secrets SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL");
  const result = stmt.run(id);
  if (result.changes > 0) {
    info(`시크릿 복원됨: ${id}`);
    return true;
  }
  return false;
}

/**
 * 보존 기간이 지난 soft-delete 항목을 일괄 영구 삭제한다.
 * 보존 기간 기본값은 두지 않는다(C18 — 미설정 = 자동 purge 없음). 호출자가 명시한 양의 정수만 받고,
 * 그 밖의 값(0·음수·소수·NaN·undefined)은 휴지통 전체를 지울 수 있으므로 DB 접근 전에 거부한다.
 * @param retentionDays - 보존 기간 (일, 양의 정수)
 * @returns 삭제된 건수
 */
export function purgeExpiredDeletes(retentionDays: number): number {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`soft-delete 보존 기간은 양의 정수(일)여야 합니다: ${String(retentionDays)}`);
  }
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const stmt = getDb().prepare("DELETE FROM secrets WHERE deleted_at IS NOT NULL AND deleted_at < ?");
  const result = stmt.run(cutoff);
  if (result.changes > 0) {
    info(`만료된 soft-delete 항목 ${result.changes}건 영구 삭제됨`);
  }
  return result.changes;
}

/**
 * soft-delete된 시크릿 목록을 반환한다.
 * @returns 복원 가능한 시크릿 목록
 */
export function listDeletedSecrets(): SecretRow[] {
  const stmt = getDb().prepare("SELECT * FROM secrets WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC");
  const rows = stmt.all() as Record<string, unknown>[];
  return rows.map(rowToSecretRow);
}

/**
 * 필터 조건으로 시크릿 목록을 조회한다.
 * @returns 시크릿 목록과 총 건수
 */
export function listSecrets(args: {
  secretType?: string;
  service?: string;
  limit?: number;
  offset?: number;
}): { secrets: SecretRow[]; total: number } {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (args.secretType) {
    conditions.push("secret_type = ?");
    params.push(args.secretType);
  }

  if (args.service) {
    conditions.push("service = ?");
    params.push(args.service);
  }

  /* soft-delete된 항목 제외 */
  conditions.push("deleted_at IS NULL");

  const where = `WHERE ${conditions.join(" AND ")}`;
  const limit = args.limit || 20;
  const offset = args.offset || 0;

  /* 총 건수 조회 */
  const countStmt = getDb().prepare(`SELECT COUNT(*) as cnt FROM secrets ${where}`);
  const countRow = countStmt.get(...params) as { cnt: number };

  /* 목록 조회 */
  const listStmt = getDb().prepare(
    `SELECT * FROM secrets ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
  );
  const rows = listStmt.all(...params, limit, offset) as Record<string, unknown>[];

  return {
    secrets: rows.map(rowToSecretRow),
    total: countRow.cnt,
  };
}

/**
 * 시크릿 총 건수를 조회한다.
 * @param groupBy - 그룹화 기준 (선택)
 * @returns 총 건수와 그룹별 분류
 */
export function countSecrets(
  groupBy?: "secret_type" | "service",
): { total: number; breakdown?: Record<string, number> } {
  const totalStmt = getDb().prepare("SELECT COUNT(*) as cnt FROM secrets WHERE deleted_at IS NULL");
  const totalRow = totalStmt.get() as { cnt: number };

  if (!groupBy) {
    return { total: totalRow.cnt };
  }

  /* 방어적 화이트리스트 검증 — SQL 인젝션 방지 */
  const allowedColumns = ["secret_type", "service"] as const;
  if (!allowedColumns.includes(groupBy as typeof allowedColumns[number])) {
    throw new Error(`허용되지 않은 그룹 기준입니다: ${groupBy}`);
  }

  const groupStmt = getDb().prepare(
    `SELECT ${groupBy} as grp, COUNT(*) as cnt FROM secrets WHERE deleted_at IS NULL GROUP BY ${groupBy}`,
  );
  const groups = groupStmt.all() as Array<{ grp: string; cnt: number }>;

  const breakdown: Record<string, number> = {};
  for (const g of groups) {
    breakdown[g.grp || "unknown"] = g.cnt;
  }

  return { total: totalRow.cnt, breakdown };
}

/**
 * 만료된 시크릿 목록을 반환한다.
 */
export function getExpiredSecrets(): SecretRow[] {
  const now = new Date().toISOString();
  const stmt = getDb().prepare(
    "SELECT * FROM secrets WHERE expires_at IS NOT NULL AND expires_at <= ? AND deleted_at IS NULL",
  );
  const rows = stmt.all(now) as Record<string, unknown>[];
  return rows.map(rowToSecretRow);
}

/**
 * 전체 시크릿을 JSON으로 내보낸다.
 * @param includeValues - true이면 값 포함, false이면 값 마스킹 (기본: false)
 */
export function exportSecrets(args: {
  includeValues?: boolean;
  secretType?: string;
  service?: string;
}): SecretRow[] {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (args.secretType) {
    conditions.push("secret_type = ?");
    params.push(args.secretType);
  }

  if (args.service) {
    conditions.push("service = ?");
    params.push(args.service);
  }

  /* soft-delete된 항목 제외 */
  conditions.push("deleted_at IS NULL");
  const where = `WHERE ${conditions.join(" AND ")}`;
  const stmt = getDb().prepare(`SELECT * FROM secrets ${where} ORDER BY created_at`);
  const rows = stmt.all(...params) as Record<string, unknown>[];

  return rows.map((row) => {
    const secret = rowToSecretRow(row);
    if (!args.includeValues) {
      secret.value = "***MASKED***";
    }
    return secret;
  });
}

/**
 * SQLCipher 연결 상태를 확인한다.
 */
export function checkSqlcipherHealth(): { ok: boolean; message: string } {
  if (!config.sqlcipher.encryptionKey) {
    return { ok: false, message: "ZIME_ENCRYPTION_KEY 미설정, secrets store 비활성" };
  }

  try {
    if (!_db) {
      return { ok: false, message: "SQLCipher DB 미초기화" };
    }
    const row = getDb().prepare("SELECT COUNT(*) as cnt FROM secrets WHERE deleted_at IS NULL").get() as { cnt: number };
    return { ok: true, message: `SQLCipher 정상 (시크릿 ${row.cnt}건)` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError(`SQLCipher 헬스체크 실패: ${msg}`);
    return { ok: false, message: `SQLCipher 오류: ${msg}` };
  }
}

/** initSqlcipher 와 같은 hex 키 규칙 — pragma 문자열에 넣기 전 인젝션 방지 */
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{32,}$/;

/**
 * 현재 암호화 키로 읽기 전용 연결을 연다 (백업 스냅샷 원본·검증 공용).
 * 읽기 전용 연결은 main·WAL 을 쓰지 않고, 자신이 마지막 연결이어도 닫을 때 checkpoint·-wal 삭제를 하지 않는다
 * (read-write 연결은 한다 — 실측). 키 값은 오류 메시지에 넣지 않는다.
 *
 * @param filePath - 열 DB 파일 절대경로 (없으면 오류 — 새 파일을 만들지 않는다)
 * @param opts.timeoutMs - busy timeout(ms). 생략하면 better-sqlite3 기본값(5000). 복원 전 현재 DB 검사는 0 을 줘,
 *   다른 복원이 배타 잠금을 쥐고 있을 때 이벤트 루프를 5초 붙잡지 않고 SQLITE_BUSY 로 바로 실패하게 한다 (G7)
 * @returns 키를 적용한 읽기 전용 연결 (호출자가 close)
 */
function openReadonlyKeyed(filePath: string, opts: { timeoutMs?: number } = {}): Database.Database {
  const key = config.sqlcipher.encryptionKey;
  if (!key || !HEX_KEY_PATTERN.test(key)) {
    throw new Error("ZIME_ENCRYPTION_KEY 가 없거나 hex 형식이 아닙니다");
  }
  const conn = new Database(filePath, {
    readonly: true,
    fileMustExist: true,
    ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
  });
  try {
    conn.pragma(`key = "x'${key}'"`);
  } catch (err) {
    conn.close();
    throw err;
  }
  return conn;
}

/**
 * SQLCipher 백업 파일을 현재 암호화 키로 열어 무결성을 검증한다 (D5).
 * 키가 틀리면 "file is not a database", 잘리거나 깨지면 integrity_check·조회가 실패하므로
 * 백업을 성공으로 세기 전에 호출한다. 오류 메시지에는 키 값을 넣지 않는다.
 * 원래 오류는 `cause` 로 남긴다 — 복원 전 현재 DB 검사가 SQLITE_BUSY(다른 복원 진행 중)를 손상과 구분하는 데 쓴다.
 *
 * @param filePath - 검증할 백업 파일 절대경로 (rollback journal 모드 단일 파일)
 * @param opts.timeoutMs - busy timeout(ms) — openReadonlyKeyed 참조 (생략하면 기본값)
 * @returns secrets 테이블 행 수 (soft-delete 포함)
 */
export function verifySqlcipherBackup(filePath: string, opts: { timeoutMs?: number } = {}): { rowCount: number } {
  let conn: Database.Database | undefined;
  try {
    conn = openReadonlyKeyed(filePath, opts);
    const integrity = conn.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") {
      throw new Error(`integrity_check=${String(integrity)}`);
    }
    const row = conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number };
    return { rowCount: row.cnt };
  } catch (err) {
    throw new Error(
      `SQLCipher 백업 검증 실패 (${path.basename(filePath)}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  } finally {
    conn?.close();
  }
}

/**
 * WAL 커밋까지 포함한 일관 스냅샷을 destPath 에 만들고 같은 키로 검증한다 (D5).
 * 이 프로세스에 열린 키 연결이 있으면 그 연결로, 없으면 읽기 전용 키 연결을 잠깐 열어 `VACUUM INTO` 한다 —
 * 백업 한 번을 위해 read-write 연결을 새로 열지 않는다(닫을 때 checkpoint·-wal 삭제 위험, 아래 N5).
 *
 * main DB 파일만 복사하면 체크포인트되지 않은 WAL 커밋을 잃는다(B0 실측: 모든 백업이 09-01 main 파일).
 * 방법 선택 근거 (설치 패키지 better-sqlite3-multiple-ciphers 12.11.1 소스·실측):
 * - `VACUUM INTO` — 원본에는 읽기 트랜잭션만 잡는다(원본 main·WAL 쓰기, checkpoint 없음). 결과 파일은 원본과
 *   같은 cipher·키로 암호화되고 rollback journal 모드 단일 파일이다(실측: 평문 헤더 없음, 같은 키로만 열림).
 * - `db.backup()` 은 대상 파일을 키 없이 연다(src/objects/backup.cpp 의 sqlite3_open_v2) → SQLite3MC 가
 *   "backup is not supported with incompatible source and target databases" 로 거부한다(실측).
 * - checkpoint+copy 는 원본 main·WAL 을 쓴다 — 호스트 데몬과 컨테이너가 Docker VM 경계를 넘어 같은 DB 를
 *   여는 구조(N5, 커널 간 WAL 공유 메모리·잠금 비보장)에서 상대편 wal-index 와 어긋날 위험을 키운다.
 *   같은 이유로 read-write 연결은 자신이 마지막이라고 판단하면 닫을 때 checkpoint 후 -wal 을 지우므로 쓰지 않는다.
 * 한계(N5 미해결): 스냅샷은 이 프로세스가 보는 WAL 인덱스 기준이다 — 다른 커널 쪽 최신 커밋이 안 보일 수 있다.
 * 동기 호출이라 이벤트 루프를 잠시 막으므로 destPath 는 로컬 스테이징 경로여야 한다(외장·NAS 직접 금지).
 *
 * @param destPath - 아직 없는 스냅샷 파일 절대경로 (0700 스테이징 디렉터리 안)
 * @returns 스냅샷 크기(bytes)와 secrets 행 수
 */
export function snapshotSqlcipherVerified(destPath: string): { bytes: number; rowCount: number } {
  try {
    if (_db) {
      _db.prepare("VACUUM INTO ?").run(destPath);
    } else {
      const source = openReadonlyKeyed(config.sqlcipher.dbPath);
      try {
        source.prepare("VACUUM INTO ?").run(destPath);
      } finally {
        source.close();
      }
    }
  } catch (err) {
    throw new Error(`SQLCipher 스냅샷 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
  fs.chmodSync(destPath, 0o600);
  const { rowCount } = verifySqlcipherBackup(destPath);
  return { bytes: fs.statSync(destPath).size, rowCount };
}

/**
 * DB를 안전하게 닫는다.
 * 데몬·API·CLI 종료 시와 복원 세션 시작 시 호출한다. 싱글턴을 먼저 비워, 닫힌 핸들이 isSqlcipherReady()=true 로
 * 남아 재사용되지 않게 한다(G7 — 복원 뒤 재초기화가 실패하면 예전 코드는 닫힌 연결을 계속 돌려줬다).
 * 같은 커널에서 마지막 연결이면 SQLite 가 닫으면서 WAL 을 main 에 합치고 -wal·-shm 을 지운다.
 *
 * @param opts.silent - true 면 "닫힘" 로그를 남기지 않는다 (CLI 종료 경로 — stderr 출력 계약 유지)
 */
export function closeSqlcipher(opts: { silent?: boolean } = {}): void {
  const db = _db;
  if (!db) return;
  _db = undefined;
  db.close();
  if (!opts.silent) info("SQLCipher 데이터베이스 닫힘");
}

/* ── SQLCipher 복원 세션 (G7·RF5·RF6) ─────────────────────────────────────────────────────────────
 * 결함: 복원이 main 파일만 덮어쓰고 옛 lineage 의 -wal·-shm 을 남겨, 다음 open 이 stale WAL 을 새 main 위에 재생했다
 * (D5 이후 백업은 VACUUM INTO 로 페이지 배치가 달라 "database disk image is malformed"·인덱스 손상, 그 전엔 조용한 무효).
 * 연결이 없는 콜드 프로세스는 검증 스냅샷도 건너뛰었고, 다른 연결이 열려 있어도 교체를 진행했다.
 * 절차: 원본 검증·정규화 → (호출자) 현재 DB 읽기 전용 검사 → 배타 잠금 → 복원 전 검증 스냅샷 → WAL 을 main 에 합쳐
 * rollback journal 전환 → 옛 main 보존 + 원자 교체 → 잠금 해제 → (호출자) 사후 검증·실패 시 되돌리기.
 * scripts/sqlcipher-snapshot.mjs 의 --restore 가 같은 순서를 빌드 없이 구현한다 — 한쪽을 바꾸면 함께 바꾼다. */

/** 복원 세션이 열려 있는 동안 true — initSqlcipher 가 교체 중인 DB 를 새로 열지 않게 즉시 거부한다 */
let _restoreInProgress = false;

/**
 * 이 프로세스에서 SQLCipher 복원 세션이 진행 중인지 돌려준다 (G7).
 * 같은 프로세스(API)에 두 번째 복원 요청이 오면 읽기 전용 검사가 배타 잠금에 막혀 busy timeout 만큼 이벤트 루프를
 * 붙잡으므로, 복원 진입부에서 먼저 확인해 즉시 거부하는 데 쓴다.
 */
export function isSqlcipherRestoreInProgress(): boolean {
  return _restoreInProgress;
}

/**
 * 서비스가 쓰는 secrets 테이블 필수 열 (initSqlcipher 의 CREATE TABLE 과 같다 — deleted_at 은 v1 마이그레이션이 추가).
 * 복원 원본에 하나라도 없으면 교체 뒤 초기화·조회가 실패하므로 교체 전에 거부한다.
 */
const REQUIRED_SECRETS_COLUMNS = [
  "id", "name", "value", "secret_type", "service", "tags", "notes", "expires_at", "created_at", "updated_at",
] as const;

/** SQLite WAL 형제 파일 접미사 */
const SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

/**
 * 복원이 main 과 함께 옮기는 형제 파일 접미사 — WAL 형제(-wal·-shm)와 rollback journal(-journal) (RC-2).
 * rollback journal 모드에서 커밋 전에 중단된 쓰기의 hot `-journal` 이 남은 채 새 main 을 넣으면, 다음 read-write open 이
 * 그 journal 을 새 main 에 되감아 인덱스가 손상된다(실측: "wrong # of entries in index"). 읽기 전용 open 은 -journal 을
 * 만들지 않으므로 removeCreatedSidecars 의 대상(SIDECAR_SUFFIXES)과는 따로 둔다.
 */
const RESTORE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

/**
 * 읽기 전용으로 연 파일 옆에 SQLite 가 새로 만든 부산물(-shm, 빈 -wal)을 지운다.
 * WAL 헤더를 가진 파일(OLD 형식 원본 복사 백업)을 읽기 전용으로 열면 빈 -wal·-shm 이 생긴다(실측) —
 * 안전백업 디렉터리에 남기지 않기 위함이다. 열기 전부터 있던 파일과 내용이 있는 -wal 은 건드리지 않는다.
 *
 * @param filePath - 읽기 전용으로 열었다 닫은 파일
 * @param absentBefore - 열기 전에 없던 접미사 목록
 */
function removeCreatedSidecars(filePath: string, absentBefore: readonly string[]): void {
  for (const suffix of absentBefore) {
    const sidecar = `${filePath}${suffix}`;
    try {
      if (!fs.existsSync(sidecar)) continue;
      if (suffix === "-wal" && fs.statSync(sidecar).size > 0) continue;
      fs.rmSync(sidecar, { force: true });
    } catch {
      /* 부산물 정리 실패는 복원 결과에 영향이 없다 */
    }
  }
}

/**
 * secrets 테이블에 서비스가 쓰는 열이 모두 있는지 확인한다 (없으면 throw).
 *
 * @param conn - 키를 적용한 연결
 */
function assertSecretsSchema(conn: Database.Database): void {
  const columns = new Set(
    (conn.prepare("PRAGMA table_info(secrets)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  const missing = REQUIRED_SECRETS_COLUMNS.filter((c) => !columns.has(c));
  if (missing.length > 0) throw new Error(`secrets 테이블 필수 열 없음: ${missing.join(", ")}`);
}

/**
 * 복원 원본을 현재 키로 검증하고 `VACUUM INTO` 로 정규화한 스테이징 파일(0600)을 만든다 (G7).
 * 원본은 읽기 전용으로만 연다. 결과는 rollback journal 단일 파일이라 -wal 이 따라오지 않고, OLD 형식(WAL 헤더 main
 * 원본 복사) 백업도 같은 형태가 된다. 키 불일치·손상·필수 열 누락이면 스테이징을 지우고 throw — 현재 DB 는 건드리지 않는다.
 *
 * @param sourcePath - 복원 원본 백업 파일
 * @param stagedPath - 아직 없는 스테이징 경로 (라이브 DB 와 같은 디렉터리 — 원자적 rename 용)
 * @returns 원본(= 스테이징) secrets 행 수 (soft-delete 포함)
 */
export function stageSqlcipherRestoreSource(sourcePath: string, stagedPath: string): { rowCount: number } {
  const absentBefore = SIDECAR_SUFFIXES.filter((suffix) => !fs.existsSync(`${sourcePath}${suffix}`));
  let source: Database.Database | undefined;
  try {
    source = openReadonlyKeyed(sourcePath);
    const integrity = source.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`integrity_check=${String(integrity)}`);
    assertSecretsSchema(source);
    const { cnt } = source.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number };
    source.prepare("VACUUM INTO ?").run(stagedPath);
    source.close();
    source = undefined;
    fs.chmodSync(stagedPath, 0o600);
    const staged = verifySqlcipherBackup(stagedPath);
    if (staged.rowCount !== cnt) {
      throw new Error(`스테이징 행 수 불일치 (원본 ${cnt}, 스테이징 ${staged.rowCount})`);
    }
    return { rowCount: cnt };
  } catch (err) {
    source?.close();
    fs.rmSync(stagedPath, { force: true });
    throw new Error(
      `복원 원본 검증 실패 (${path.basename(sourcePath)}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    removeCreatedSidecars(sourcePath, absentBefore);
  }
}

/** SQLCipher 복원 세션 — beginSqlcipherRestore 가 돌려준다 */
export interface SqlcipherRestoreSession {
  /** 세션 시작 때 현재 DB(main 파일)가 있었는지 */
  readonly hasCurrentDb: boolean;
  /**
   * 배타 연결로 현재 DB 의 VACUUM INTO 스냅샷을 만들고 같은 키로 검증한다 (WAL 커밋 포함, 0600).
   *
   * @param destPath - 아직 없는 스냅샷 경로 (로컬 스테이징)
   */
  snapshotTo(destPath: string): { bytes: number; rowCount: number };
  /**
   * 현재 DB 의 WAL 을 main 에 합쳐 rollback journal 로 바꾸고(-wal 제거, -shm 삭제), 옛 main 을 asidePath 로 보존한 뒤
   * stagedPath 를 main 자리에 원자적으로 넣는다 — 새 main 옆에 옛 lineage 의 -wal·-shm 이 남지 않는다.
   * 현재 DB 가 없으면(DR) 고아 -wal·-shm·-journal 을 asidePath 이름 옆으로 옮기고 stagedPath 를 새로 만든다(그사이 생긴
   * main 이 있으면 거부) — hot -journal 이 남으면 다음 read-write open 이 새 main 에 되감는다(RC-2).
   * 교체 전에 스테이징 파일을, 교체 뒤에 디렉터리를 fsync 한다(정전 뒤 새 이름이 빈·잘린 파일을 가리키지 않게).
   *
   * @param stagedPath - stageSqlcipherRestoreSource 가 만든 스테이징 파일
   * @param asidePath - 아직 없는 옛 main 보존 경로 (같은 디렉터리)
   * @returns 옛 main 보존 경로 (현재 DB 가 없었으면 null)와 DR 에서 옮긴 고아 -wal·-shm·-journal 경로 목록
   */
  swapIn(stagedPath: string, asidePath: string): { previousDbPath: string | null; movedSidecars: string[] };
  /** 배타 연결을 닫고 세션을 끝낸다 (멱등) */
  close(): void;
}

/** link(2) 를 지원하지 않는 파일시스템 오류 — 이때만 rename 으로 대체한다 (EEXIST 등은 그대로 실패) */
const LINK_UNSUPPORTED_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

/**
 * 파일 내용을 디스크에 내린다 — rename·link 로 main 자리에 넣기 전에 호출한다 (G7).
 * 실패하면 throw — 아직 교체 전이라 현재 DB 는 그대로다.
 *
 * @param filePath - fsync 할 파일
 */
function fsyncFile(filePath: string): void {
  const fd = fs.openSync(filePath, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 디렉터리 항목 변경(rename·link)을 디스크에 내린다 — 교체 뒤 best-effort (G7).
 * 디렉터리 fsync 를 지원하지 않는 파일시스템도 있으므로 실패는 무시한다 — 교체는 이미 끝났고 사후 검증이 뒤따른다.
 *
 * @param dirPath - fsync 할 디렉터리
 */
function fsyncDirBestEffort(dirPath: string): void {
  try {
    fsyncFile(dirPath);
  } catch {
    /* 지원하지 않는 FS — 무시 */
  }
}

/**
 * SQLCipher 복원 세션을 연다 (G7·RF5).
 * 이 프로세스의 연결을 닫은 뒤, 현재 DB 가 있으면 read-write 연결을 `locking_mode=EXCLUSIVE` + `BEGIN EXCLUSIVE`
 * (busy timeout 0)로 열어 배타 잠금을 잡고 세션 내내 유지한다. 같은 커널의 다른 연결(daemon·API·worker·다른 CLI,
 * 읽기 전용 포함)이 있으면 SQLITE_BUSY 로 즉시 거부한다(실측). 잠금 동안 다른 프로세스는 옛 DB 를 읽지 못해 교체 중간
 * 상태를 보지 않는다. 다른 커널(N5 — Docker VM 경계 너머) 연결의 잠금은 보이지 않으므로 운영 절차로 멈춰야 한다.
 * 호출자는 이 함수 전에 현재 DB 를 읽기 전용으로 검사해야 한다 — 손상 DB 를 read-write 로 열었다 닫으면 SQLite 가
 * stale 프레임을 main 에 체크포인트한다(실측). 세션 동안 initSqlcipher 는 거부되고, 호출자는 반드시 close() 한다.
 *
 * @returns 복원 세션
 */
export function beginSqlcipherRestore(): SqlcipherRestoreSession {
  if (_restoreInProgress) throw new Error("SQLCipher 복원이 이미 진행 중입니다");
  const key = config.sqlcipher.encryptionKey;
  if (!key || !HEX_KEY_PATTERN.test(key)) throw new Error("ZIME_ENCRYPTION_KEY 가 없거나 hex 형식이 아닙니다");
  const dbPath = config.sqlcipher.dbPath;
  _restoreInProgress = true;
  let conn: Database.Database | undefined;
  try {
    closeSqlcipher();
    if (fs.existsSync(dbPath)) {
      conn = new Database(dbPath, { fileMustExist: true, timeout: 0 });
      conn.pragma(`key = "x'${key}'"`);
      conn.pragma("locking_mode = EXCLUSIVE");
      conn.exec("BEGIN EXCLUSIVE; COMMIT;");
    }
  } catch (err) {
    /* 잠금을 못 잡은 연결은 WAL 을 열지 않았으므로 닫아도 checkpoint·삭제가 없다 */
    try {
      conn?.close();
    } catch {
      /* 닫기 실패는 원래 오류를 가리지 않는다 */
    }
    _restoreInProgress = false;
    if ((err as { code?: unknown }).code === "SQLITE_BUSY") {
      /* API 경로(원격 CLI)에서 "API 도 멈추라" 는 따를 수 없는 안내라, 멈출 대상(worker·host daemon)과 host 절차를 적는다 (OD1).
       * watchdog 을 남겨 두면 stale heartbeat 를 보고 1분 안에 host daemon 을 다시 띄워(launchctl load) host 커널 연결이
       * 생기므로 — 이 잠금으로는 보이지 않는다(N5) — watchdog 을 먼저 내리라고 적는다 (ARCH-2) */
      throw new Error(
        "다른 프로세스·연결(daemon·API·worker·다른 CLI)이 secrets.db 를 열고 있어 SQLCipher 복원을 거부합니다 — " +
          "watchdog → host daemon 순서로 LaunchAgent 를 bootout 하고(watchdog 이 남아 있으면 1분 안에 daemon 을 다시 띄운다) " +
          "worker 컨테이너를 멈춘 뒤 다시 시도하거나, README 'SQLCipher 복원 절차'(host 절차: watchdog·daemon " +
          "bootout → api·worker 컨테이너 정지 → host 에서 복원)를 따르세요 (Docker VM 경계 너머의 연결은 이 잠금으로 감지되지 않는다)",
      );
    }
    throw new Error(`SQLCipher 복원용 배타 연결 실패: ${err instanceof Error ? err.message : String(err)}`);
  }

  let closed = false;
  return {
    hasCurrentDb: conn !== undefined,
    snapshotTo(destPath: string) {
      if (closed || !conn) throw new Error("현재 DB 배타 연결이 없어 복원 전 스냅샷을 만들 수 없습니다");
      conn.prepare("VACUUM INTO ?").run(destPath);
      fs.chmodSync(destPath, 0o600);
      const { rowCount } = verifySqlcipherBackup(destPath);
      return { bytes: fs.statSync(destPath).size, rowCount };
    },
    swapIn(stagedPath: string, asidePath: string) {
      if (closed) throw new Error("닫힌 복원 세션입니다");
      fsyncFile(stagedPath); /* 교체 전 — 실패하면 현재 DB 무변경 */
      if (!conn) {
        const movedSidecars: string[] = [];
        for (const suffix of RESTORE_SIDECAR_SUFFIXES) {
          if (fs.existsSync(`${dbPath}${suffix}`)) {
            fs.renameSync(`${dbPath}${suffix}`, `${asidePath}${suffix}`);
            movedSidecars.push(`${asidePath}${suffix}`);
          }
        }
        let linked = true;
        try {
          fs.linkSync(stagedPath, dbPath); /* 그사이 다른 프로세스가 main 을 만들었으면 EEXIST 로 거부 */
        } catch (err) {
          if (!LINK_UNSUPPORTED_CODES.has(String((err as NodeJS.ErrnoException).code))) throw err;
          linked = false;
        }
        if (linked) {
          fs.unlinkSync(stagedPath);
        } else {
          /* link 를 지원하지 않는 FS — conn 분기와 같은 rename 대체. rename 은 기존 main 을 덮어쓰므로 먼저 없음을 확인한다
           * (확인~rename 사이의 짧은 창은 남는다 — link 미지원 FS 의 알려진 한계) */
          if (fs.existsSync(dbPath)) throw new Error("복원 중 다른 프로세스가 secrets.db 를 새로 만들었습니다 — 교체를 중단합니다");
          fs.renameSync(stagedPath, dbPath);
        }
        fsyncDirBestEffort(path.dirname(dbPath));
        return { previousDbPath: null, movedSidecars };
      }
      /* 배타 연결이 닫힐 때 경로 이름으로 -wal 을 지우는 동작이 새 main 에 닿지 않도록, 교체 전에 WAL 을 끝낸다 */
      const mode = conn.pragma("journal_mode = DELETE", { simple: true });
      if (mode !== "delete") throw new Error(`현재 DB 를 rollback journal 로 전환하지 못했습니다: ${String(mode)}`);
      if (fs.existsSync(`${dbPath}-wal`)) throw new Error("현재 DB 의 -wal 을 정리하지 못했습니다");
      fs.rmSync(`${dbPath}-shm`, { force: true }); /* 옛 lineage 의 파생 인덱스 — 새 main 옆에 남기지 않는다 */
      let linked = true;
      try {
        fs.linkSync(dbPath, asidePath); /* 옛 main 에 이름 하나를 더 붙여 main 경로가 비는 순간을 없앤다 */
      } catch (err) {
        if (!LINK_UNSUPPORTED_CODES.has(String((err as NodeJS.ErrnoException).code))) throw err;
        linked = false;
        fs.renameSync(dbPath, asidePath);
      }
      try {
        fs.renameSync(stagedPath, dbPath);
      } catch (err) {
        if (linked) fs.unlinkSync(asidePath);
        else fs.renameSync(asidePath, dbPath);
        throw err;
      }
      fsyncDirBestEffort(path.dirname(dbPath));
      return { previousDbPath: asidePath, movedSidecars: [] };
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        conn?.close();
      } finally {
        _restoreInProgress = false;
      }
    },
  };
}

/**
 * 복원 사후 검증이 실패했을 때 교체 전 상태로 되돌린다 (G7).
 * 새 main 과 그 -wal·-shm·-journal 을 failedPath 세트로 옮기고, swapIn 이 보존한 옛 main 을 제자리로 돌린다 — 실패본 옆의
 * -journal 을 남기면 되돌린 옛 main 위에 되감긴다(RC-2).
 * 옛 main 은 swapIn 이 WAL 을 합친 rollback journal 단일 파일이라 단독으로 완전하다.
 *
 * @param previousDbPath - swapIn 이 보존한 옛 main (현재 DB 가 없었으면 null — 실패본만 치운다)
 * @param failedPath - 실패본을 옮길 경로 (아직 없는 경로)
 */
export function rollbackSqlcipherRestore(previousDbPath: string | null, failedPath: string): void {
  const dbPath = config.sqlcipher.dbPath;
  _restoreInProgress = true;
  try {
    closeSqlcipher();
    for (const suffix of ["", ...RESTORE_SIDECAR_SUFFIXES]) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.renameSync(`${dbPath}${suffix}`, `${failedPath}${suffix}`);
    }
    if (previousDbPath) fs.renameSync(previousDbPath, dbPath);
  } finally {
    _restoreInProgress = false;
  }
}
