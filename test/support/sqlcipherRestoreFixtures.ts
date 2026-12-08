/**
 * G7 복원 회귀 테스트 공용 픽스처 — 합성 키·임시 디렉터리만 쓴다(실제 DB·키와 무관).
 *
 * "one-shot 프로세스가 close 없이 끝난" 파일 세트(main + -wal + -shm)를 만들고, D5 형식(VACUUM INTO) 백업을 만들며,
 * 파일 세트를 원본 무변경으로 관찰한다(사본을 열어 확인).
 */
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3-multiple-ciphers";

/** initSqlcipher 가 만드는 운영 스키마 (v1 — deleted_at 포함) */
export const PROD_SCHEMA = `
  CREATE TABLE secrets (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, value TEXT NOT NULL,
    secret_type TEXT NOT NULL DEFAULT 'api-key', service TEXT, tags TEXT DEFAULT '[]', notes TEXT,
    expires_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')), deleted_at TEXT
  );
  CREATE INDEX idx_secrets_type ON secrets(secret_type);
  CREATE INDEX idx_secrets_service ON secrets(service);
  CREATE INDEX idx_secrets_name ON secrets(name);
  CREATE INDEX idx_secrets_expires ON secrets(expires_at);
  CREATE INDEX idx_secrets_deleted ON secrets(deleted_at);
  CREATE TABLE _schema_version (version INTEGER PRIMARY KEY);
  INSERT INTO _schema_version VALUES (1);
`;

/**
 * 키를 적용한 연결을 연다.
 *
 * @param filePath - DB 파일
 * @param key - hex 키
 * @param readonly - 읽기 전용 여부
 */
export function openKeyed(filePath: string, key: string, readonly = false): Database.Database {
  const conn = new Database(filePath, readonly ? { readonly: true, fileMustExist: true } : {});
  conn.pragma(`key = "x'${key}'"`);
  return conn;
}

/**
 * 시크릿 행을 넣는다 (인덱스 페이지까지 바뀌도록 expires_at 도 채운다).
 *
 * @param conn - 쓰기 연결
 * @param prefix - 이름 접두어
 * @param count - 행 수
 */
export function insertSecrets(conn: Database.Database, prefix: string, count: number): void {
  if (count <= 0) return; /* 필수 열이 없는 스키마(원본 검증 테스트)에서도 0행이면 문장을 준비하지 않는다 */
  const insert = conn.prepare(
    "INSERT INTO secrets (id, name, value, secret_type, service, expires_at) VALUES (?, ?, ?, 'password', 'svc', ?)",
  );
  for (let i = 0; i < count; i += 1) insert.run(randomUUID(), `${prefix}-${i}`, "v".repeat(120), `2099-01-${String((i % 28) + 1).padStart(2, "0")}`);
}

/**
 * close 없이 끝난 프로세스가 남긴 것과 같은 파일 세트를 dbPath 에 만든다.
 * checkpointRows 행을 넣고 main 에 체크포인트한 뒤 walRows 행을 더 넣어 WAL 에만 두고, writer 가 열린 채 세트를 복사한다.
 * 복사본을 여는 연결은 없다 — 콜드 프로세스가 마주치는 상태다.
 *
 * @param dbPath - 만들 라이브 DB 경로
 * @param key - hex 키
 * @param opts.checkpointRows - main 에 체크포인트할 행 수 (0 이면 main 은 헤더뿐)
 * @param opts.walRows - WAL 에만 남길 행 수
 * @param opts.prefix - 이름 접두어
 */
export function makeUncleanDb(
  dbPath: string,
  key: string,
  opts: { checkpointRows: number; walRows: number; prefix: string },
): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  const originDir = mkdtempSync(path.join(tmpdir(), "zime-g7-origin-"));
  const origin = path.join(originDir, "secrets.db");
  const writer = openKeyed(origin, key);
  try {
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.exec(PROD_SCHEMA);
    if (opts.checkpointRows > 0) {
      insertSecrets(writer, `${opts.prefix}-main`, opts.checkpointRows);
      writer.pragma("wal_checkpoint(TRUNCATE)");
    }
    insertSecrets(writer, `${opts.prefix}-wal`, opts.walRows);
    for (const suffix of ["", "-wal", "-shm"]) copyFileSync(`${origin}${suffix}`, `${dbPath}${suffix}`);
  } finally {
    writer.close();
    rmSync(originDir, { recursive: true, force: true });
  }
}

/**
 * rollback journal 모드 DB 에서 쓰기 트랜잭션이 커밋 전에 중단된 파일 세트(main + hot `-journal`)를 dbPath 에 만든다 (RC-2).
 * 캐시를 줄여 커밋 전에 바뀐 페이지가 main 에 쓰이게 한 뒤, writer 가 트랜잭션을 연 채 main·-journal 을 복사한다.
 * 다음 read-write open 은 이 journal 을 main 에 되감고(hot journal), 읽기 전용 open 은 되감지 못해
 * "attempt to write a readonly database" 로 실패한다(실측). 복사본을 여는 연결은 없다.
 *
 * @param dbPath - 만들 라이브 DB 경로
 * @param key - hex 키
 * @param rows - 중단 전에 커밋된 행 수
 */
export function makeHotJournalDb(dbPath: string, key: string, rows: number): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(`${dbPath}${suffix}`, { force: true });
  const workDir = mkdtempSync(path.join(tmpdir(), "zime-rc2-hotjournal-"));
  const origin = path.join(workDir, "secrets.db");
  const writer = openKeyed(origin, key);
  try {
    writer.pragma("journal_mode = DELETE");
    writer.exec(PROD_SCHEMA);
    insertSecrets(writer, "hot", rows);
    writer.pragma("cache_size = 2");
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("UPDATE secrets SET value = value || 'x'");
    insertSecrets(writer, "uncommitted", 40);
    if (!existsSync(`${origin}-journal`)) throw new Error("전제 실패: 커밋 전 rollback journal 이 생기지 않았다");
    for (const suffix of ["", "-journal"]) copyFileSync(`${origin}${suffix}`, `${dbPath}${suffix}`);
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * D5 형식(VACUUM INTO, rollback journal 단일 파일) 백업을 만든다.
 *
 * @param backupPath - 만들 백업 경로
 * @param key - hex 키
 * @param rows - 행 수
 * @param prefix - 이름 접두어
 * @param schema - 스키마 SQL (기본 운영 스키마)
 */
export function makeVacuumBackup(backupPath: string, key: string, rows: number, prefix: string, schema = PROD_SCHEMA): void {
  mkdirSync(path.dirname(backupPath), { recursive: true });
  const workDir = mkdtempSync(path.join(tmpdir(), "zime-g7-backup-"));
  const conn = openKeyed(path.join(workDir, "src.db"), key);
  try {
    conn.exec(schema);
    insertSecrets(conn, prefix, rows);
    conn.prepare("VACUUM INTO ?").run(backupPath);
  } finally {
    conn.close();
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * main·-wal 해시 (-shm 은 읽기 전용 연결도 재구성하는 파생 인덱스라 제외).
 *
 * @param dbPath - 라이브 DB 경로
 */
export function mainWalHashes(dbPath: string): { main: string | null; wal: string | null } {
  const h = (p: string) => (existsSync(p) ? createHash("sha256").update(readFileSync(p)).digest("hex") : null);
  return { main: h(dbPath), wal: h(`${dbPath}-wal`) };
}

/**
 * 파일 세트를 임시 사본으로 복사해 연다 — 원본 무변경. 다음 opener 가 보게 될 상태(WAL 재생 포함)를 돌려준다.
 *
 * @param dbPath - 관찰할 DB 경로
 * @param key - hex 키
 */
export function probeCopy(dbPath: string, key: string): { integrity?: unknown; rows?: number; names?: string[]; error?: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "zime-g7-probe-"));
  try {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (existsSync(`${dbPath}${suffix}`)) copyFileSync(`${dbPath}${suffix}`, path.join(dir, `p.db${suffix}`));
    }
    const conn = openKeyed(path.join(dir, "p.db"), key);
    try {
      const integrity = conn.pragma("integrity_check", { simple: true });
      const names = (conn.prepare("SELECT name FROM secrets ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
      return { integrity, rows: names.length, names };
    } finally {
      conn.close();
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 가짜 docker CLI 를 binDir 에 만든다 — OD1 host 복원 가드용. 실제 Docker 를 부르지 않으므로 테스트를 돌리는 host 에
 * zime-memory 컨테이너가 떠 있어도(M4) 결과가 같다. 동작은 실행 시점 환경변수로 정한다:
 *   ZM_FAKE_DOCKER_PS         `docker ps` stdout (줄바꿈 구분 컨테이너 이름, 비우면 실행 중 컨테이너 없음)
 *   ZM_FAKE_DOCKER_PS_RC      `docker ps` 종료 코드 (기본 0)
 *   ZM_FAKE_DOCKER_PS_STDERR  `docker ps` stderr
 *   ZM_FAKE_DOCKER_MOUNTS     `docker inspect` 응답 파일 — 줄마다 "<컨테이너>\t<bind host 경로>"
 *   ZM_FAKE_DOCKER_INSPECT_RC `docker inspect` 종료 코드 (기본 0)
 *
 * @param binDir - 가짜 명령 디렉터리 (PATH 맨 앞에 둔다)
 */
export function installFakeDocker(binDir: string): void {
  mkdirSync(binDir, { recursive: true });
  const script = [
    "#!/bin/sh",
    'case "$1" in',
    "  ps)",
    '    if [ -n "$ZM_FAKE_DOCKER_PS_STDERR" ]; then printf \'%s\\n\' "$ZM_FAKE_DOCKER_PS_STDERR" >&2; fi',
    '    if [ -n "$ZM_FAKE_DOCKER_PS" ]; then printf \'%s\\n\' "$ZM_FAKE_DOCKER_PS"; fi',
    '    exit "${ZM_FAKE_DOCKER_PS_RC:-0}" ;;',
    "  inspect)",
    "    for last; do :; done",
    '    if [ -n "$ZM_FAKE_DOCKER_MOUNTS" ] && [ -f "$ZM_FAKE_DOCKER_MOUNTS" ]; then',
    "      awk -F '\\t' -v n=\"$last\" '$1 == n { print $2 }' \"$ZM_FAKE_DOCKER_MOUNTS\"",
    "    fi",
    '    exit "${ZM_FAKE_DOCKER_INSPECT_RC:-0}" ;;',
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(path.join(binDir, "docker"), script);
  chmodSync(path.join(binDir, "docker"), 0o755);
}

/** 연결 보유 자식 프로세스 핸들 */
export interface Holder {
  /** 명령을 보내고 응답을 기다린다 */
  call(msg: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** 연결을 닫고 프로세스를 끝낸다 */
  stop(): Promise<void>;
}

/**
 * secrets.db 를 열어 둔 다른 프로세스(daemon·API 와 같은 상태)를 띄운다 — IPC 명령으로만 동작한다.
 *
 * @param dbPath - 열 DB
 * @param key - hex 키
 * @param mode - "rw"(WAL 쓰기 연결) 또는 "ro"(읽기 전용 연결)
 */
export async function startHolder(dbPath: string, key: string, mode: "rw" | "ro"): Promise<Holder> {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "sqlcipher-holder.mjs");
  const child: ChildProcess = fork(script, [], { execArgv: [], stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const pending: Array<(m: Record<string, unknown>) => void> = [];
  child.on("message", (m) => pending.shift()?.(m as Record<string, unknown>));
  const call = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      pending.push(resolve);
      child.send(msg);
    });
  const opened = await call({ op: "open", dbPath, key, mode });
  if (opened.ok !== true) throw new Error(`holder open 실패: ${String(opened.error)}`);
  return {
    call,
    async stop() {
      await call({ op: "close" });
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.disconnect();
      await exited;
    },
  };
}
