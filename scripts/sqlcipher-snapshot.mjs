#!/usr/bin/env node
/**
 * SQLCipher 검증 스냅샷·복원 도우미 — scripts/ssh-backup.sh 전용 (D5·G7)
 *
 * 사용법:
 *   ZIME_ENCRYPTION_KEY=<hex> node scripts/sqlcipher-snapshot.mjs <원본 secrets.db> <새 스냅샷 경로>
 *   ZIME_ENCRYPTION_KEY=<hex> node scripts/sqlcipher-snapshot.mjs --restore <라이브 secrets.db> <복원 원본> <복원 전 스냅샷 경로>
 *
 * - 라이브 DB 를 파일째 복사하지 않는다 — main 파일만 복사하면 체크포인트되지 않은 WAL 커밋을 잃는다.
 *   CLI 의 src/services/sqlcipherService.ts `snapshotSqlcipherVerified`·`verifySqlcipherBackup` 과 같은 방법
 *   (`VACUUM INTO` + 같은 키로 integrity_check·secrets 조회)을 빌드 없이 쓰도록 옮긴 것이다 — 한쪽을 바꾸면 함께 바꾼다.
 * - 원본은 읽기 전용 키 연결로만 연다. 읽기 전용 연결은 main·WAL 을 쓰지 않고, 자신이 마지막 연결이어도 닫을 때
 *   checkpoint·-wal 삭제를 하지 않는다(read-write 연결은 한다 — host·컨테이너가 Docker VM 경계를 넘어 같은 DB 를
 *   여는 구조에서 운영 WAL 을 지울 위험).
 * - --restore 는 src/services/sqlcipherRestore.ts `restoreSqlcipherFromFile` 과 같은 순서다(G7 — 한쪽을 바꾸면 함께 바꾼다):
 *   host 복원 가드(OD1) → 원본 검증·정규화 → 현재 DB 읽기 전용 검사(busy timeout 0, BUSY 는 "진행 중인 복원" 으로 분류) →
 *   배타 잠금(다른 연결이 있으면 거부) → 복원 전 검증 스냅샷 → WAL 을 main 에 합쳐 rollback journal 전환 →
 *   스테이징 fsync → 옛 main 보존 + 원자 교체(DR 에서 link 미지원이면 rename 대체, DR 의 고아 -wal·-shm·-journal 은 옆으로
 *   옮김) → 디렉터리 fsync → 사후 검증 → 보존본(옛 main·옮긴 고아 파일) 0600(성공 뒤에만, RB-L1).
 *   예전 restore 는 원격 스냅샷을 rsync 로 라이브 main 위에 바로 받아 옛 -wal·-shm 이 남았고, 다음 open 이 stale WAL 을
 *   재생해 DB 가 손상·무효화됐다.
 *   TS 경로와 다른 점(OD8 수용 — helper 테스트·변이로 묶는다):
 *   · 복원 전 스냅샷을 배타 잠금 안에서 인자로 받은 경로(ssh-backup.sh 의 SAFETY_DIR)로 직접 VACUUM INTO 한다
 *     (TS 는 TMPDIR 스테이징 뒤 timeout 가능한 OS child 로 복사). 같은 이름이 있으면 거부하는 것은 같다.
 *   · 사후 검증이 실패해도 자동으로 되돌리지 않는다 — 이전 DB 보존 경로를 오류에 남기고 운영자가 수동 복구한다.
 *   · 결과 DB 는 rollback journal(DELETE) 모드로 남는다 — 다음 운영 연결(initSqlcipher)이 WAL 로 되돌린다.
 *   중복 규모(리뷰 F3): 이 파일의 코드 줄(주석·빈 줄 제외)은 후보 58 → 378(복원 약 140 — RB-L1 보존본 권한 10 포함, 원본 검증·스테이징 약 70, host 가드
 *   약 110)로, OD8 결정 문구의 "약 150줄"보다 크다 — host 가드(OD1)가 나중에 정해져 함께 복제됐다(배포 승인 때 owner 재확인).
 * - 키는 환경변수로만 받는다(명령줄 금지 — 프로세스 목록 노출). 출력·오류에 키를 넣지 않는다.
 * - umask 0077 로 스냅샷을 처음부터 0600 으로 만든다. 검증에 실패하면 만든 파일을 지우고 exit 1 — 검증 안 된
 *   파일이 백업으로 오인되지 않게 한다.
 */
import Database from "better-sqlite3-multiple-ciphers";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

/** sqlcipherService.initSqlcipher 와 같은 hex 키 규칙 — pragma 문자열에 넣기 전 인젝션 방지 */
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{32,}$/;
/** sqlcipherService.REQUIRED_SECRETS_COLUMNS 와 같다 — 서비스가 쓰는 secrets 필수 열 */
const REQUIRED_SECRETS_COLUMNS = ["id", "name", "value", "secret_type", "service", "tags", "notes", "expires_at", "created_at", "updated_at"];
/** link(2) 미지원 파일시스템 오류 — 이때만 rename 으로 대체한다 */
const LINK_UNSUPPORTED_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);
/**
 * DR 에서 main 과 함께 옮기는 고아 형제 파일 (sqlcipherService.RESTORE_SIDECAR_SUFFIXES 와 같다 — RC-2).
 * 커밋 전에 중단된 쓰기의 hot -journal 이 남으면 다음 read-write open 이 새 main 에 되감아 인덱스가 손상된다.
 */
const RESTORE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"];

/**
 * 키를 적용한 읽기 전용 연결을 연다.
 *
 * @param {string} filePath - 열 DB 파일 (없으면 오류 — 새 파일을 만들지 않는다)
 * @param {string} key - hex 암호화 키
 * @param {number} [timeoutMs] - busy timeout(ms). 생략하면 기본값(5000) — 복원 전 현재 DB 검사는 0 (BUSY 즉시 분류)
 * @returns {import("better-sqlite3-multiple-ciphers").Database} 호출자가 close 하는 연결
 */
function openReadonlyKeyed(filePath, key, timeoutMs) {
  const conn = new Database(filePath, {
    readonly: true,
    fileMustExist: true,
    ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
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
 * 파일을 같은 키로 열어 integrity_check 와 secrets 조회를 확인한다 (verifySqlcipherBackup 과 같다).
 *
 * @param {string} filePath - 검증할 파일
 * @param {string} key - hex 암호화 키
 * @param {number} [timeoutMs] - busy timeout(ms) — openReadonlyKeyed 참조
 * @returns {number} secrets 행 수 (soft-delete 포함)
 */
function verifyFile(filePath, key, timeoutMs) {
  const conn = openReadonlyKeyed(filePath, key, timeoutMs);
  try {
    const integrity = conn.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`integrity_check=${String(integrity)}`);
    return conn.prepare("SELECT COUNT(*) AS cnt FROM secrets").get().cnt;
  } finally {
    conn.close();
  }
}

/**
 * 원본을 VACUUM INTO 로 스냅샷하고 같은 키로 검증한다.
 *
 * @param {string} sourcePath - 라이브 secrets.db
 * @param {string} destPath - 아직 없는 스냅샷 경로
 * @param {string} key - hex 암호화 키
 * @returns {{ bytes: number, rowCount: number }} 검증된 스냅샷 크기와 secrets 행 수
 */
function snapshotVerified(sourcePath, destPath, key) {
  const source = openReadonlyKeyed(sourcePath, key);
  try {
    source.prepare("VACUUM INTO ?").run(destPath);
  } finally {
    source.close();
  }
  return { bytes: statSync(destPath).size, rowCount: verifyFile(destPath, key) };
}

/**
 * 읽기 전용으로 연 파일 옆에 새로 생긴 -shm·빈 -wal 을 지운다 (sqlcipherService.removeCreatedSidecars 와 같다).
 *
 * @param {string} filePath - 열었다 닫은 파일
 * @param {string[]} absentBefore - 열기 전에 없던 접미사
 */
function removeCreatedSidecars(filePath, absentBefore) {
  for (const suffix of absentBefore) {
    const sidecar = `${filePath}${suffix}`;
    try {
      if (!existsSync(sidecar) || (suffix === "-wal" && statSync(sidecar).size > 0)) continue;
      rmSync(sidecar, { force: true });
    } catch {
      /* 부산물 정리 실패는 결과에 영향 없음 */
    }
  }
}

/**
 * 복원 원본을 검증·정규화해 스테이징 파일을 만든다 (stageSqlcipherRestoreSource 와 같다).
 *
 * @param {string} sourcePath - 복원 원본
 * @param {string} stagedPath - 아직 없는 스테이징 경로 (라이브 DB 와 같은 디렉터리)
 * @param {string} key - hex 암호화 키
 * @returns {number} secrets 행 수
 */
function stageSource(sourcePath, stagedPath, key) {
  const absentBefore = ["-wal", "-shm"].filter((s) => !existsSync(`${sourcePath}${s}`));
  try {
    const source = openReadonlyKeyed(sourcePath, key);
    let rows;
    try {
      const integrity = source.pragma("integrity_check", { simple: true });
      if (integrity !== "ok") throw new Error(`integrity_check=${String(integrity)}`);
      const columns = new Set(source.prepare("PRAGMA table_info(secrets)").all().map((c) => c.name));
      const missing = REQUIRED_SECRETS_COLUMNS.filter((c) => !columns.has(c));
      if (missing.length > 0) throw new Error(`secrets 테이블 필수 열 없음: ${missing.join(", ")}`);
      rows = source.prepare("SELECT COUNT(*) AS cnt FROM secrets").get().cnt;
      source.prepare("VACUUM INTO ?").run(stagedPath);
    } finally {
      source.close();
    }
    const staged = verifyFile(stagedPath, key);
    if (staged !== rows) throw new Error(`스테이징 행 수 불일치 (원본 ${rows}, 스테이징 ${staged})`);
    return rows;
  } catch (err) {
    rmSync(stagedPath, { force: true });
    throw new Error(`복원 원본 검증 실패 (${path.basename(sourcePath)}): ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    removeCreatedSidecars(sourcePath, absentBefore);
  }
}

/** OD1 host 복원 가드가 확인하는 컨테이너 — compose.api.yml 의 container_name (sqlcipherRestore.GUARDED_CONTAINERS 와 같다) */
const GUARDED_CONTAINERS = ["zime-memory-api", "zime-memory-worker"];
/** docker 호출 제한 시간(ms) — 멈춘 Docker 가 복원을 무한정 붙잡지 않게 한다 */
const DOCKER_TIMEOUT_MS = 15_000;
/** docker 가 데몬에 연결하지 못했을 때의 stderr (Docker 29.8.1 실측) — 데몬이 꺼져 있으면 컨테이너도 돌 수 없다 */
const DOCKER_DAEMON_UNREACHABLE = /cannot connect to the docker daemon|failed to connect to the docker api/i;
/** macOS host 에서 docker CLI 없음을 우회하는 일회성 환경변수 — 정확히 "1" 일 때만 (sqlcipherRestore.SKIP_DOCKER_GUARD_ENV 와 같다, RC-1) */
const SKIP_DOCKER_GUARD_ENV = "ZIME_RESTORE_SKIP_DOCKER_GUARD";

/**
 * docker CLI 를 셸 없이 동기로 실행한다.
 *
 * @param {string[]} args - docker 인자
 * @returns {{ ok: boolean, notFound: boolean, timedOut: boolean, stdout: string, stderr: string }} 실행 결과
 */
function runDocker(args) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: DOCKER_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  return {
    ok: !r.error && r.status === 0,
    notFound: r.error?.code === "ENOENT",
    timedOut: r.error?.code === "ETIMEDOUT" || r.signal !== null,
    stdout: String(r.stdout ?? ""),
    stderr: String(r.stderr ?? ""),
  };
}

/**
 * 경로의 실제 위치 — 없는 꼬리 구간은 가장 가까운 존재하는 조상의 realpath 뒤에 붙인다 (sqlcipherRestore.resolveRealPath 와 같다).
 *
 * @param {string} target - 경로
 * @returns {string} 실제 경로
 */
function resolveRealPath(target) {
  const abs = path.resolve(target);
  const rest = [];
  let dir = abs;
  for (;;) {
    try {
      return path.join(realpathSync(dir), ...rest);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return abs;
      rest.unshift(path.basename(dir));
      dir = parent;
    }
  }
}

/**
 * 대상 경로와 그 조상 디렉터리들의 파일 식별자(`dev:ino`) — 글자 경로와 실제 경로 양쪽을 따라 올라간다
 * (sqlcipherRestore.pathIdentities 와 같다 — 심링크·firmlink 별칭 경로도 같은 곳으로 본다).
 *
 * @param {string} target - 대상 경로 (secrets.db)
 * @returns {Set<string>} 존재하는 대상·조상의 `dev:ino` 집합
 */
function pathIdentities(target) {
  const ids = new Set();
  for (const start of [path.resolve(target), resolveRealPath(target)]) {
    for (let p = start; ; p = path.dirname(p)) {
      try {
        const st = statSync(p);
        ids.add(`${st.dev}:${st.ino}`);
      } catch {
        /* 아직 없는 꼬리 구간 */
      }
      if (path.dirname(p) === p) break;
    }
  }
  return ids;
}

/**
 * host 복원 가드 (OD1 — sqlcipherRestore.assertNoRunningContainerHoldsDb 와 같은 판정).
 * 이 secrets.db 를 bind mount 한 zime-memory api·worker 컨테이너가 실행 중이면 거부한다 — 컨테이너(Docker VM 커널)의
 * 잠금은 아래 배타 잠금으로 보이지 않는다(N5). docker CLI 가 PATH 에 없으면 macOS host 는 거부하고(RC-1 — 비로그인 ssh·
 * launchd 의 기본 PATH 에는 Docker Desktop 의 /usr/local/bin 이 없다, ZIME_RESTORE_SKIP_DOCKER_GUARD=1 일 때만 진행)
 * Linux(컨테이너 안)는 경고만 남기고 진행한다. 데몬에 연결되지 않으면 경고만 남기고 진행하고, 그 밖의 docker 실패와
 * host 에서 확인할 수 없는 마운트 경로는 거부한다(fail-closed).
 *
 * @param {string} dbPath - 복원할 라이브 secrets.db
 */
function assertNoRunningContainerHoldsDb(dbPath) {
  const ps = runDocker(["ps", "--format", "{{.Names}}"]);
  if (ps.notFound) {
    if (process.platform === "darwin") {
      if (process.env[SKIP_DOCKER_GUARD_ENV] !== "1") {
        throw new Error(
          "host 복원 가드: docker CLI 를 PATH 에서 찾지 못해 api·worker 컨테이너 가동 여부를 확인할 수 없어 복원을 거부합니다 " +
            "(macOS — 비로그인 ssh·launchd 의 기본 PATH 에는 Docker Desktop 의 /usr/local/bin 이 없다) — " +
            "PATH 에 docker 위치를 넣어 다시 실행하세요(예: PATH=/usr/local/bin:/opt/homebrew/bin:$PATH). " +
            `docker 가 설치되지 않은 머신에서만 ${SKIP_DOCKER_GUARD_ENV}=1 로 이 확인을 건너뛸 수 있습니다`,
        );
      }
      process.stderr.write(
        `[sqlcipher-snapshot] 경고: ${SKIP_DOCKER_GUARD_ENV}=1 — docker CLI 가 없어 api·worker 컨테이너 가동 여부를 확인하지 않고 진행합니다\n`,
      );
      return;
    }
    process.stderr.write(
      "[sqlcipher-snapshot] 경고: docker CLI 가 PATH 에 없어 api·worker 컨테이너 가동 여부를 확인하지 않았습니다 — " +
        "운영 DB 라면 README 'SQLCipher 복원 절차'대로 두 컨테이너를 먼저 멈추세요\n",
    );
    return;
  }
  if (!ps.ok) {
    if (!ps.timedOut && DOCKER_DAEMON_UNREACHABLE.test(ps.stderr)) {
      process.stderr.write("[sqlcipher-snapshot] 경고: Docker 데몬에 연결되지 않아(꺼져 있음) api·worker 컨테이너가 실행 중일 수 없다고 보고 진행합니다\n");
      return;
    }
    const reason = ps.stderr.trim().split("\n")[0] || (ps.timedOut ? "timeout" : "docker ps 실패");
    throw new Error(
      `host 복원 가드: docker ps 로 api·worker 컨테이너 가동 여부를 확인할 수 없어 복원을 거부합니다 (${reason}) — ` +
        "Docker 상태를 확인하거나 Docker 를 완전히 종료한 뒤 다시 실행하세요",
    );
  }
  const names = ps.stdout.split(/[\n,]/).map((n) => n.trim()).filter(Boolean); /* 이름이 여럿이면 쉼표로 이어 나온다 */
  const running = GUARDED_CONTAINERS.filter((name) => names.includes(name));
  if (running.length === 0) return;

  const dbIds = pathIdentities(dbPath);
  const holders = [];
  for (const name of running) {
    const inspect = runDocker(["inspect", "--format", '{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source}}{{end}}{{end}}', name]);
    if (!inspect.ok) {
      throw new Error(
        `host 복원 가드: 실행 중인 ${name} 컨테이너의 마운트를 확인할 수 없어 복원을 거부합니다 ` +
          `(${inspect.stderr.trim().split("\n")[0] || "docker inspect 실패"}) — README 'SQLCipher 복원 절차'대로 먼저 멈추세요`,
      );
    }
    for (const source of inspect.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      let id;
      try {
        const st = statSync(source); /* 심링크는 따라간다 */
        id = `${st.dev}:${st.ino}`;
      } catch {
        holders.push(`${name}(${source} — host 에서 경로 확인 불가)`);
        continue;
      }
      if (dbIds.has(id)) holders.push(`${name}(${source})`);
    }
  }
  if (holders.length > 0) {
    throw new Error(
      `host 복원 가드: 실행 중인 컨테이너가 이 secrets.db 를 마운트하고 있어 복원을 거부합니다 — ${holders.join(", ")}. ` +
        "README 'SQLCipher 복원 절차'대로 watchdog·host daemon 을 bootout 하고 " +
        "`docker compose stop zime-memory-api zime-memory-worker` 로 멈춘 뒤 다시 실행하세요",
    );
  }
  process.stderr.write(`[sqlcipher-snapshot] 경고: ${running.join("·")} 컨테이너가 실행 중이지만 이 DB 를 마운트하지 않아 진행합니다\n`);
}

/**
 * 파일(또는 디렉터리) 내용을 디스크에 내린다 — sqlcipherService.fsyncFile 과 같다.
 *
 * @param {string} filePath - fsync 할 경로
 */
function fsyncPath(filePath) {
  const fd = openSync(filePath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 교체 뒤 디렉터리 항목 변경을 디스크에 내린다 — 지원하지 않는 FS 는 무시한다 (sqlcipherService.fsyncDirBestEffort 와 같다).
 *
 * @param {string} dirPath - 디렉터리
 */
function fsyncDirBestEffort(dirPath) {
  try {
    fsyncPath(dirPath);
  } catch {
    /* 지원하지 않는 FS — 무시 */
  }
}

/**
 * 라이브 DB 를 복원 원본으로 교체한다 (G7·RF5·RF6 — restoreSqlcipherFromFile 과 같은 순서).
 *
 * @param {string} dbPath - 라이브 secrets.db
 * @param {string} sourcePath - 복원 원본 (내려받은 원격 스냅샷 등)
 * @param {string} preRestorePath - 아직 없는 복원 전 스냅샷 경로 (현재 DB 가 있을 때만 만든다)
 * @param {string} key - hex 암호화 키
 */
function restoreMode(dbPath, sourcePath, preRestorePath, key) {
  if (existsSync(preRestorePath)) throw new Error(`복원 전 스냅샷 경로가 이미 있습니다: ${preRestorePath}`);
  /* 0. host 복원 가드 (OD1) — 다른 커널(컨테이너)의 연결은 아래 배타 잠금으로 보이지 않는다 */
  assertNoRunningContainerHoldsDb(dbPath);
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const stagedPath = path.join(path.dirname(dbPath), `.${path.basename(dbPath)}.restore-${process.pid}-${randomUUID()}`);
  let asidePath = `${dbPath}.pre-restore-${ts}.db`;
  if (existsSync(asidePath)) asidePath = `${dbPath}.pre-restore-${ts}-${randomUUID().slice(0, 8)}.db`;
  let conn;
  const moved = []; /* DR 에서 옮긴 고아 -wal·-shm·-journal — 성공 뒤 보존본 권한 조정(RB-L1) 대상 */
  try {
    /* 1. 원본 검증·정규화 */
    const rows = stageSource(sourcePath, stagedPath, key);

    /* 2. 현재 DB 읽기 전용 검사 — read-write 로 먼저 열면 손상 DB 의 stale 프레임이 닫힐 때 main 에 체크포인트된다.
     *    busy timeout 0: 다른 복원이 배타 잠금을 쥐고 있으면 5초 기다린 뒤 "손상" 으로 오진하지 않고 바로 BUSY 로 분류한다 */
    const hasCurrent = existsSync(dbPath);
    if (hasCurrent) {
      try {
        verifyFile(dbPath, key, 0);
      } catch (err) {
        if (err?.code === "SQLITE_BUSY") {
          throw new Error(
            "다른 SQLCipher 복원(또는 배타 연결)이 진행 중이라 현재 secrets DB 를 검사할 수 없어 복원을 중단합니다 — 진행 중인 복원이 끝난 뒤 다시 실행하세요",
          );
        }
        throw new Error(
          `현재 secrets DB 를 현재 키로 검증할 수 없어 복원을 중단합니다(fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    /* 3. 배타 잠금 — 같은 커널의 다른 연결(데몬·API·worker·CLI, 읽기 전용 포함)이 있으면 SQLITE_BUSY */
    if (hasCurrent) {
      try {
        conn = new Database(dbPath, { fileMustExist: true, timeout: 0 });
        conn.pragma(`key = "x'${key}'"`);
        conn.pragma("locking_mode = EXCLUSIVE");
        conn.exec("BEGIN EXCLUSIVE; COMMIT;");
      } catch (err) {
        conn?.close(); /* 잠금을 못 잡은 연결은 WAL 을 열지 않았으므로 닫아도 checkpoint·삭제가 없다 */
        conn = undefined;
        if (err && err.code === "SQLITE_BUSY") {
          throw new Error(
            "다른 프로세스·연결(daemon·API·worker·다른 CLI)이 secrets.db 를 열고 있어 복원을 거부합니다 — " +
              "README 'SQLCipher 복원 절차'대로 watchdog·host daemon 을 bootout 하고 api·worker 컨테이너를 멈춘 뒤 다시 실행하세요",
          );
        }
        throw err;
      }

      /* 4. 복원 전 검증 스냅샷 (WAL 커밋 포함) — VACUUM INTO 가 쓰는 도중 실패해도(디스크 부족·크기 제한) 만든 파일을
       *    지운다(ARCH-3). 남으면 정상 이름의 0바이트·부분 파일이 list-backups 에 보이고 prune 개수를 차지한다.
       *    경로는 시작 때 없음을 확인했으므로 지우는 파일은 이번에 만든 것이다 */
      try {
        conn.prepare("VACUUM INTO ?").run(preRestorePath);
        const preRows = verifyFile(preRestorePath, key);
        process.stdout.write(`[sqlcipher-snapshot] 복원 전 스냅샷 검증 완료: ${path.basename(preRestorePath)} (secrets ${preRows}행)\n`);
      } catch (err) {
        rmSync(preRestorePath, { force: true });
        throw err;
      }

      /* 5. WAL 을 main 에 합치고 rollback journal 로 — 배타 연결이 닫힐 때 경로 이름으로 -wal 을 지우는 동작이 새 main 에 닿지 않게 */
      const mode = conn.pragma("journal_mode = DELETE", { simple: true });
      if (mode !== "delete") throw new Error(`현재 DB 를 rollback journal 로 전환하지 못했습니다: ${String(mode)}`);
      if (existsSync(`${dbPath}-wal`)) throw new Error("현재 DB 의 -wal 을 정리하지 못했습니다");
      rmSync(`${dbPath}-shm`, { force: true });

      /* 6. 스테이징 fsync → 옛 main 보존(이름 추가) + 원자 교체 → 디렉터리 fsync */
      fsyncPath(stagedPath);
      let linked = true;
      try {
        linkSync(dbPath, asidePath);
      } catch (err) {
        if (!LINK_UNSUPPORTED_CODES.has(String(err?.code))) throw err;
        linked = false;
        renameSync(dbPath, asidePath);
      }
      try {
        renameSync(stagedPath, dbPath);
      } catch (err) {
        if (linked) unlinkSync(asidePath);
        else renameSync(asidePath, dbPath);
        throw err;
      }
      fsyncDirBestEffort(path.dirname(dbPath));
      conn.close();
      conn = undefined;
    } else {
      /* 현재 DB 없음(DR) — 고아 -wal·-shm·-journal 을 옮기고 스테이징을 원자적으로 만든다(그사이 생긴 main 이 있으면 EEXIST) */
      fsyncPath(stagedPath);
      for (const suffix of RESTORE_SIDECAR_SUFFIXES) {
        if (existsSync(`${dbPath}${suffix}`)) {
          renameSync(`${dbPath}${suffix}`, `${asidePath}${suffix}`);
          moved.push(`${asidePath}${suffix}`);
        }
      }
      let linked = true;
      try {
        linkSync(stagedPath, dbPath);
      } catch (err) {
        if (!LINK_UNSUPPORTED_CODES.has(String(err?.code))) throw err;
        linked = false;
      }
      if (linked) {
        unlinkSync(stagedPath);
      } else {
        /* link 미지원 FS — conn 분기와 같은 rename 대체. rename 은 기존 main 을 덮어쓰므로 먼저 없음을 확인한다 */
        if (existsSync(dbPath)) throw new Error("복원 중 다른 프로세스가 secrets.db 를 새로 만들었습니다 — 교체를 중단합니다");
        renameSync(stagedPath, dbPath);
      }
      fsyncDirBestEffort(path.dirname(dbPath));
      if (moved.length > 0) {
        process.stdout.write(`[sqlcipher-snapshot] 현재 DB 없이 남아 있던 고아 -wal·-shm·-journal 보관: ${moved.map((p) => path.basename(p)).join(", ")}\n`);
      }
    }

    /* 7. 사후 검증 — 스크립트는 자동으로 되돌리지 않는다: 이전 DB 경로를 알려 운영자가 판단한다 */
    let after;
    try {
      after = verifyFile(dbPath, key);
    } catch (err) {
      throw new Error(`복원 후 검증 실패 (${err instanceof Error ? err.message : String(err)}) — 이전 DB: ${hasCurrent ? asidePath : "없음"}`);
    }
    if (after !== rows) throw new Error(`복원 후 행 수 불일치 (${after} ≠ ${rows}) — 이전 DB: ${hasCurrent ? asidePath : "없음"}`);
    /* 8. 보존본 권한 (RB-L1 — TS 6 단계와 같다) — 옛 main 은 link·rename 으로 원래 DB 의 모드(0644 일 수 있다)를 물려받는다.
     *    사후 검증까지 끝난 뒤에만 0600 으로 좁힌다(실패 경로의 수동 복구 대상은 그대로). 실패하면 경고만 — 교체는 끝났다 */
    for (const kept of hasCurrent ? [asidePath] : moved) {
      try {
        chmodSync(kept, 0o600);
      } catch (err) {
        process.stderr.write(
          `[sqlcipher-snapshot] 경고: 보존본 권한을 0600 으로 바꾸지 못했습니다 — 직접 chmod 600 하세요: ${kept} (${err instanceof Error ? err.message : String(err)})\n`,
        );
      }
    }
    process.stdout.write(
      `[sqlcipher-snapshot] 복원 완료: secrets ${rows}행` + (hasCurrent ? `, 이전 DB 보존: ${path.basename(asidePath)}` : "") + "\n",
    );
  } finally {
    try {
      conn?.close();
    } catch {
      /* 이미 오류 경로 */
    }
    rmSync(stagedPath, { force: true });
  }
}

/** 인자·키를 검사하고 스냅샷(또는 --restore 복원)을 수행한다. 실패하면 이번에 만든 파일만 지우고 exit 1 */
function main() {
  const args = process.argv.slice(2);
  const key = process.env.ZIME_ENCRYPTION_KEY ?? "";
  if (args[0] === "--restore") {
    if (args.length !== 4 || !args[1] || !args[2] || !args[3]) {
      throw new Error("사용법: ZIME_ENCRYPTION_KEY=<hex> node sqlcipher-snapshot.mjs --restore <라이브 secrets.db> <복원 원본> <복원 전 스냅샷 경로>");
    }
    if (!HEX_KEY_PATTERN.test(key)) throw new Error("ZIME_ENCRYPTION_KEY 가 없거나 hex 형식이 아닙니다");
    process.umask(0o077);
    restoreMode(args[1], args[2], args[3], key);
    return;
  }
  if (args.length !== 2 || !args[0] || !args[1]) {
    throw new Error("사용법: ZIME_ENCRYPTION_KEY=<hex> node sqlcipher-snapshot.mjs <원본 secrets.db> <새 스냅샷 경로>");
  }
  const [sourcePath, destPath] = args;
  if (!HEX_KEY_PATTERN.test(key)) throw new Error("ZIME_ENCRYPTION_KEY 가 없거나 hex 형식이 아닙니다");
  if (existsSync(destPath)) throw new Error(`스냅샷 경로가 이미 있습니다: ${destPath}`);

  process.umask(0o077);
  try {
    const { bytes, rowCount } = snapshotVerified(sourcePath, destPath, key);
    process.stdout.write(
      `[sqlcipher-snapshot] 검증 완료: ${path.basename(destPath)} (${bytes} bytes, secrets ${rowCount}행)\n`,
    );
  } catch (err) {
    rmSync(destPath, { force: true });
    throw err;
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(`[sqlcipher-snapshot] 실패: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
