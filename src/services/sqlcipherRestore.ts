/**
 * SQLCipher 백업 복원 (G7·RF5·RF6)
 *
 * 결함: memory_restore restore-sqlcipher 가 main 파일만 copyFile 로 덮어써, 옛 lineage 의 -wal·-shm 이 새 main 옆에 남았다.
 * 다음 open 이 stale WAL 을 새 main 위에 재생해 D5(VACUUM INTO 백업) 이후 "database disk image is malformed" 로 secrets DB 가
 * 손상됐고(초기화 실패 연결이 닫히며 stale 프레임을 main 에 체크포인트), 연결이 없는 콜드 프로세스는 검증 스냅샷을 건너뛰었다.
 * 다른 연결(daemon·API·worker)이 열려 있어도 교체를 진행해 복원이 무효화되거나 페이지가 섞였다(RF5). 키를 확인하기 전에
 * main 을 바꿔 틀린 키로도 라이브 DB 가 손상됐다.
 *
 * 순서 (한 단계라도 실패하면 뒤 단계를 하지 않는다 — 4 전까지는 현재 DB 무변경):
 *   0. host 복원 가드(OD1) — docker CLI 로 이 DB 를 마운트한 api·worker 컨테이너가 실행 중인지 보고 거부
 *      (macOS host 에서 docker CLI 를 PATH 에서 찾지 못하면 거부 — RC-1)
 *   1. 원본 검증·정규화 → 라이브 DB 디렉터리에 스테이징 (VACUUM INTO, 0600, 필수 열 확인)
 *   2. 복원 전 스냅샷 자리 준비 — TMPDIR 스테이징·안전백업 디렉터리를 쓸 수 없으면 중단
 *   3. 현재 DB 읽기 전용 검사 (키·integrity — main·-wal 무변경, busy timeout 0). 손상이면 fail-closed (owner 수용),
 *      SQLITE_BUSY(다른 복원이 배타 잠금 중)면 손상으로 오진하지 않고 "끝난 뒤 재시도" 로 거부
 *   4. 배타 세션: 다른 연결이 있으면 거부 → 복원 전 검증 스냅샷을 안전백업에 보관 → WAL 정리 → 옛 main 보존 + 원자 교체.
 *      교체 전에 실패하면 이 프로세스의 원래 연결을 되살린다(X5)
 *   5. 사후 검증 — 운영 연결로 다시 열어 integrity·행 수 확인. 실패하면 이전 DB 로 되돌린다
 *   6. 보존본 권한 — 성공한 뒤에만 옛 main(DR 이면 옮긴 고아 형제 파일)을 0600 으로 좁힌다(RB-L1). 실패하면 경고만 남긴다
 */

import path from "path";
import { execFile } from "child_process";
import { chmodSync, existsSync, realpathSync, rmSync, statSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { randomUUID } from "crypto";
import { config } from "../config.js";
import { info, warn } from "../utils/logger.js";
import {
  beginSqlcipherRestore,
  getDb,
  initSqlcipher,
  isSqlcipherReady,
  isSqlcipherRestoreInProgress,
  rollbackSqlcipherRestore,
  stageSqlcipherRestoreSource,
  verifySqlcipherBackup,
} from "./sqlcipherService.js";
import { ensureSafetyBackupDir, storeSqlcipherSafetySnapshot } from "./safetyService.js";

/** restoreSqlcipherFromFile 결과 */
export interface SqlcipherRestoreResult {
  /** 복원된 secrets 행 수 (soft-delete 포함) */
  rowCount: number;
  /** 안전백업 디렉터리에 보관한 복원 전 검증 스냅샷 파일명 (현재 DB 가 없었으면 null) */
  preRestoreBackup: string | null;
  /** 교체된 옛 main 보존 경로 — WAL 을 합친 단독 완전 파일 (현재 DB 가 없었으면 null) */
  previousDbPath: string | null;
  /** 현재 DB 가 없을 때(DR) 옆에 남아 있던 고아 -wal·-shm·-journal 을 옮긴 경로 (없으면 빈 배열) */
  orphanSidecars: string[];
}

/** OD1 host 복원 가드가 확인하는 컨테이너 — compose.api.yml 의 container_name */
const GUARDED_CONTAINERS = ["zime-memory-api", "zime-memory-worker"] as const;
/** docker 호출 제한 시간 — 멈춘 Docker 가 복원을 무한정 붙잡지 않게 한다 */
const DOCKER_TIMEOUT_MS = 15_000;
/**
 * macOS host 에서 docker CLI 없음을 우회하는 일회성 환경변수 — 값이 정확히 "1" 일 때만 (RC-1).
 * docker 가 설치되지 않은 macOS 머신의 로컬 복원용이다. docker CLI 가 있으면 이 값과 무관하게 가드가 판정한다.
 */
const SKIP_DOCKER_GUARD_ENV = "ZIME_RESTORE_SKIP_DOCKER_GUARD";
/**
 * docker CLI 가 데몬에 연결하지 못했을 때의 stderr (Docker 29.8.1 실측: unix 소켓은 "failed to connect to the docker API",
 * tcp 는 "Cannot connect to the Docker daemon"). 데몬이 꺼져 있으면 이 host 의 컨테이너도 돌 수 없으므로 진행한다.
 */
const DOCKER_DAEMON_UNREACHABLE = /cannot connect to the docker daemon|failed to connect to the docker api/i;
/** 컨테이너의 bind mount host 경로만 한 줄씩 출력하는 docker inspect 템플릿 (named volume·tmpfs 제외) */
const BIND_SOURCES_TEMPLATE = '{{range .Mounts}}{{if eq .Type "bind"}}{{println .Source}}{{end}}{{end}}';

/**
 * docker CLI 를 셸 없이 실행한다 (timeout 이 지나면 child 를 끝내고 오류).
 *
 * @param args - docker 인자
 * @returns stdout
 */
function runDocker(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: DOCKER_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr) }));
      else resolve(String(stdout));
    });
  });
}

/**
 * 경로의 실제 위치를 돌려준다 — 없는 꼬리 구간은 가장 가까운 존재하는 조상의 realpath 뒤에 그대로 붙인다.
 *
 * @param target - 절대 또는 상대 경로
 */
function resolveRealPath(target: string): string {
  const abs = path.resolve(target);
  const rest: string[] = [];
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
 * 대상 경로와 그 조상 디렉터리들의 파일 식별자(`dev:ino`) — 글자 그대로의 경로와 실제 경로(심링크 해석) 양쪽을 따라 올라간다.
 * 경로 문자열 대신 식별자로 비교해 심링크·macOS firmlink(`/Users` ↔ `/System/Volumes/Data/Users`) 같은 별칭 경로도
 * 같은 곳으로 본다. 아직 없는 꼬리 구간은 건너뛴다.
 *
 * @param target - 대상 경로 (secrets.db)
 * @returns 존재하는 대상·조상의 `dev:ino` 집합
 */
function pathIdentities(target: string): Set<string> {
  const ids = new Set<string>();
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
 * host 복원 가드 (OD1) — 이 secrets.db 를 bind mount 한 zime-memory api·worker 컨테이너가 실행 중이면 복원을 거부한다.
 * 컨테이너(Docker VM 커널)의 SQLite 잠금은 host 커널에서 보이지 않아 배타 잠금(RF5)으로는 감지되지 않는다(N5). 그 상태로
 * main 을 바꾸면 옛 inode 에 쓴 내용이 유실되고, 그 연결이 닫힐 때 경로 이름으로 새 DB 의 -wal·-shm 을 지울 수 있다.
 * - docker CLI 가 PATH 에 없으면: Linux(API 컨테이너 안)는 확인할 수 없으므로 경고만 남기고 진행한다. macOS host 에는
 *   Linux 컨테이너가 없어 이 경우는 "컨테이너 안" 이 아니라 "PATH 에 없음" 이다 — 비로그인 ssh·launchd 의 기본 PATH
 *   (/usr/bin:/bin:/usr/sbin:/sbin)에는 Docker Desktop 의 /usr/local/bin 이 없어, 예전에는 컨테이너가 DB 를 연 채로도
 *   경고만 남기고 교체했다(RC-1). 그래서 macOS 는 거부하고, docker 가 설치되지 않은 머신만 ZIME_RESTORE_SKIP_DOCKER_GUARD=1
 *   로 우회한다.
 * - Docker 데몬에 연결되지 않으면(꺼짐) 컨테이너도 돌 수 없으므로 경고만 남기고 진행한다.
 * - 그 밖의 docker 실패(timeout·권한 등)나 host 에서 확인할 수 없는 마운트 경로는 fail-closed 로 거부한다.
 * - api·worker 가 실행 중이어도 이 DB 를 마운트하지 않았으면(E2E·격리 DB) 진행한다 — 가드는 같은 파일 공유만 막는다.
 *   bind 원본이 이 DB 파일이나 그 조상 디렉터리와 같은 파일(`dev:ino`)이면 "마운트했다" 로 본다(별칭 경로 포함).
 * scripts/sqlcipher-snapshot.mjs 의 --restore 가 같은 판정을 한다 — 한쪽을 바꾸면 함께 바꾼다.
 *
 * @param dbPath - 복원할 라이브 secrets.db 경로
 * @param platform - 실행 host 플랫폼 (기본 process.platform — 테스트가 두 분기를 한 host 에서 확인하려고 바꾼다)
 */
export async function assertNoRunningContainerHoldsDb(
  dbPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let names: string[];
  try {
    /* 한 컨테이너가 이름을 여럿 가지면 쉼표로 이어 나온다 */
    names = (await runDocker(["ps", "--format", "{{.Names}}"])).split(/[\n,]/).map((n) => n.trim()).filter(Boolean);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (e.code === "ENOENT") {
      if (platform === "darwin") {
        if (process.env[SKIP_DOCKER_GUARD_ENV] !== "1") {
          throw new Error(
            "host 복원 가드: docker CLI 를 PATH 에서 찾지 못해 api·worker 컨테이너 가동 여부를 확인할 수 없어 복원을 거부합니다 " +
              "(macOS — 비로그인 ssh·launchd 의 기본 PATH 에는 Docker Desktop 의 /usr/local/bin 이 없다) — " +
              "PATH 에 docker 위치를 넣어 다시 실행하세요(예: PATH=/usr/local/bin:/opt/homebrew/bin:$PATH). " +
              `docker 가 설치되지 않은 머신에서만 ${SKIP_DOCKER_GUARD_ENV}=1 로 이 확인을 건너뛸 수 있습니다`,
          );
        }
        warn(`[RESTORE] ${SKIP_DOCKER_GUARD_ENV}=1 — docker CLI 가 없어 api·worker 컨테이너 가동 여부를 확인하지 않고 진행합니다`);
        return;
      }
      warn(
        "[RESTORE] docker CLI 가 PATH 에 없어 api·worker 컨테이너 가동 여부를 확인하지 않았습니다(컨테이너 안이거나 docker 미설치) — " +
          "host 에서 운영 DB 를 복원한다면 README 'SQLCipher 복원 절차'대로 두 컨테이너를 먼저 멈추세요",
      );
      return;
    }
    if (!e.killed && DOCKER_DAEMON_UNREACHABLE.test(e.stderr ?? "")) {
      warn("[RESTORE] Docker 데몬에 연결되지 않아(꺼져 있음) api·worker 컨테이너가 실행 중일 수 없다고 보고 진행합니다");
      return;
    }
    const reason = (e.stderr ?? "").trim().split("\n")[0] || e.message;
    throw new Error(
      `host 복원 가드: docker ps 로 api·worker 컨테이너 가동 여부를 확인할 수 없어 복원을 거부합니다 (${reason}) — ` +
        "Docker 상태를 확인하거나 Docker 를 완전히 종료한 뒤 다시 실행하세요",
    );
  }
  const running = GUARDED_CONTAINERS.filter((name) => names.includes(name));
  if (running.length === 0) return;

  const dbIds = pathIdentities(dbPath);
  const holders: string[] = [];
  for (const name of running) {
    let sources: string[];
    try {
      sources = (await runDocker(["inspect", "--format", BIND_SOURCES_TEMPLATE, name]))
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch (err) {
      const e = err as { stderr?: string; message?: string };
      throw new Error(
        `host 복원 가드: 실행 중인 ${name} 컨테이너의 마운트를 확인할 수 없어 복원을 거부합니다 ` +
          `(${(e.stderr ?? "").trim().split("\n")[0] || e.message}) — README 'SQLCipher 복원 절차'대로 먼저 멈추세요`,
      );
    }
    for (const source of sources) {
      let id: string;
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
  warn(`[RESTORE] ${running.join("·")} 컨테이너가 실행 중이지만 이 DB(${dbPath})를 마운트하지 않아 진행합니다`);
}

/**
 * 이 프로세스에서 restoreSqlcipherFromFile 이 실행 중인지 — 첫 await 전에 동기로 세운다.
 * 같은 프로세스(API)에 복원 요청 두 건이 겹치면 두 번째가 읽기 전용 검사에서 배타 잠금에 막혀 busy timeout 만큼
 * 이벤트 루프를 붙잡고 엉뚱한 사유로 실패하므로, 진입 즉시 거부한다.
 */
let restoreRunning = false;

/**
 * 같은 디렉터리에 아직 없는 경로를 만든다 (같은 초 재실행 충돌 방지).
 *
 * @param base - 기본 경로 (확장자 포함)
 */
function uniquePath(base: string): string {
  if (!existsSync(base)) return base;
  const ext = path.extname(base);
  return `${base.slice(0, base.length - ext.length)}-${randomUUID().slice(0, 8)}${ext}`;
}

/**
 * SQLCipher 백업 파일로 라이브 secrets DB 를 복원한다 (G7·RF5·RF6).
 * 콜드(연결 없는) 프로세스든 웜 프로세스든 같은 절차를 탄다 — 복원 전 검증 스냅샷은 현재 DB 가 있으면 항상 만들고,
 * 만들 수 없으면(TMPDIR·안전백업 디렉터리 쓰기 불가, 키 불일치, 손상) 현재 DB 를 바꾸기 전에 실패한다.
 *
 * @param sourcePath - 복원 원본 백업 파일 절대경로 (호출자가 경로 검증을 마친 것)
 * @param opts.backupReason - 복원 전 스냅샷 파일명의 사유 (기본 "pre-restore" → secrets_pre-restore_<ts>.db)
 * @returns 복원 결과
 */
export async function restoreSqlcipherFromFile(
  sourcePath: string,
  opts: { backupReason?: string } = {},
): Promise<SqlcipherRestoreResult> {
  if (restoreRunning || isSqlcipherRestoreInProgress()) {
    throw new Error("SQLCipher 복원이 이미 진행 중입니다 — 끝난 뒤 다시 시도하세요");
  }
  restoreRunning = true;
  try {
    return await restoreSqlcipherFromFileOnce(sourcePath, opts);
  } finally {
    restoreRunning = false;
  }
}

/**
 * restoreSqlcipherFromFile 본체 — 호출자가 restoreRunning 으로 직렬화한 뒤 부른다.
 *
 * @param sourcePath - 복원 원본 백업 파일 절대경로
 * @param opts.backupReason - 복원 전 스냅샷 파일명의 사유
 * @returns 복원 결과
 */
async function restoreSqlcipherFromFileOnce(
  sourcePath: string,
  opts: { backupReason?: string },
): Promise<SqlcipherRestoreResult> {
  const dbPath = config.sqlcipher.dbPath;
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const stagedPath = path.join(path.dirname(dbPath), `.${path.basename(dbPath)}.restore-${process.pid}-${randomUUID()}`);
  let stagingDir: string | undefined;
  try {
    /* 0. host 복원 가드 (OD1) — 다른 커널(컨테이너)의 연결은 아래 배타 잠금으로 보이지 않는다 */
    await assertNoRunningContainerHoldsDb(dbPath);

    /* 1. 원본 검증·정규화 */
    const { rowCount } = stageSqlcipherRestoreSource(sourcePath, stagedPath);

    /* 2. 복원 전 스냅샷 자리 — 여기서 실패하면 현재 DB 를 건드리지 않은 채 끝난다 */
    try {
      stagingDir = await mkdtemp(path.join(tmpdir(), "zime-sqlcipher-restore-"));
    } catch (err) {
      throw new Error(
        `복원 전 SQLCipher 스냅샷 스테이징(TMPDIR)을 만들 수 없어 복원을 중단합니다: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!(await ensureSafetyBackupDir())) {
      throw new Error(
        `안전백업 디렉터리를 쓸 수 없어 복원 전 SQLCipher 스냅샷을 보관할 수 없습니다: ${config.backup.safetyBackupDir}`,
      );
    }

    /* 3. 현재 DB 읽기 전용 검사 — read-write 로 먼저 열면 손상 DB 의 stale 프레임이 닫힐 때 main 에 체크포인트된다.
     *    busy timeout 0: 다른 복원이 배타 잠금을 쥐고 있으면 5초 기다린 뒤 "손상" 으로 오진하지 않고 바로 BUSY 로 분류한다 */
    if (existsSync(dbPath)) {
      try {
        verifySqlcipherBackup(dbPath, { timeoutMs: 0 });
      } catch (err) {
        if ((err as { cause?: { code?: unknown } }).cause?.code === "SQLITE_BUSY") {
          /* 진행 중인 복원 옆에서 파일을 옮기라고 안내하면 위험하다 — 기다렸다 다시 하라고만 한다 */
          throw new Error(
            "다른 SQLCipher 복원(또는 배타 연결)이 진행 중이라 현재 secrets DB 를 검사할 수 없어 복원을 중단합니다 — " +
              "진행 중인 복원이 끝난 뒤 다시 시도하세요",
          );
        }
        /* 격리 안내 — watchdog 을 남기면 daemon 이 되살아나고(ARCH-2), hot rollback journal(-journal, 읽기 전용 검사가
         * "attempt to write a readonly database" 로 실패)을 남기고 옮기면 DR 복원 뒤 새 main 에 되감긴다(RC-2) */
        throw new Error(
          `현재 secrets DB 를 현재 키로 검증할 수 없어 SQLCipher 복원을 중단합니다(fail-closed): ` +
            `${err instanceof Error ? err.message : String(err)} — watchdog·host daemon·API·worker 를 모두 멈춘 뒤(watchdog 먼저) ` +
            `secrets.db·secrets.db-wal·secrets.db-shm·secrets.db-journal 을 다른 곳으로 옮겨 보관하고 ` +
            `README 'SQLCipher 복원 절차'(host 절차)로 다시 실행하세요`,
        );
      }
    }

    /* 4. 배타 세션 — 세션이 이 프로세스의 연결을 먼저 닫으므로, 교체 전에 실패하면 원래 준비돼 있던 연결을 되살린다 (X5) */
    const wasReady = isSqlcipherReady();
    let swapped = false;
    let preRestoreBackup: string | null = null;
    let previousDbPath: string | null = null;
    let orphanSidecars: string[] = [];
    try {
      const session = beginSqlcipherRestore();
      try {
        if (session.hasCurrentDb) {
          const snapshotPath = path.join(stagingDir, "secrets.db");
          const meta = session.snapshotTo(snapshotPath);
          preRestoreBackup = path.basename(
            await storeSqlcipherSafetySnapshot(snapshotPath, meta, opts.backupReason ?? "pre-restore"),
          );
          info(`[RESTORE] 복원 전 검증 스냅샷: ${preRestoreBackup} (${meta.rowCount}행)`);
        }
        ({ previousDbPath, movedSidecars: orphanSidecars } = session.swapIn(
          stagedPath,
          uniquePath(`${dbPath}.pre-restore-${ts}.db`),
        ));
        swapped = true;
        if (previousDbPath) info(`[RESTORE] 교체 전 DB 보존: ${previousDbPath}`);
        if (orphanSidecars.length > 0) info(`[RESTORE] 현재 DB 없이 남아 있던 고아 -wal·-shm·-journal 보관: ${orphanSidecars.join(", ")}`);
      } finally {
        session.close();
      }
    } catch (err) {
      /* 교체 전 실패 = 현재 DB 무변경. 웜 API 싱글턴이 닫힌 채 남으면 store all 검색·getByStore 가 secrets 를 조용히 뺀다 */
      if (wasReady && !swapped) {
        await initSqlcipher().catch((reinitErr: unknown) =>
          warn(`[RESTORE] 거부된 복원 뒤 연결 재초기화 실패: ${reinitErr instanceof Error ? reinitErr.message : String(reinitErr)}`),
        );
      }
      throw err;
    }

    /* 5. 사후 검증 — 실패하면 이전 DB 로 되돌린다 */
    try {
      if (!isSqlcipherReady()) await initSqlcipher();
      const db = getDb();
      const integrity = db.pragma("integrity_check", { simple: true });
      const { cnt } = db.prepare("SELECT COUNT(*) AS cnt FROM secrets").get() as { cnt: number };
      if (integrity !== "ok" || cnt !== rowCount) {
        throw new Error(`integrity_check=${String(integrity)}, 행 수 ${cnt} (기대 ${rowCount})`);
      }
    } catch (err) {
      const failedPath = uniquePath(`${dbPath}.failed-restore-${ts}.db`);
      let outcome = previousDbPath ? "이전 DB 로 되돌렸습니다" : "복원본을 치웠습니다";
      try {
        rollbackSqlcipherRestore(previousDbPath, failedPath);
        if (previousDbPath) {
          await initSqlcipher().catch((reinitErr: unknown) =>
            warn(`[RESTORE] 되돌린 DB 재초기화 실패: ${reinitErr instanceof Error ? reinitErr.message : String(reinitErr)}`),
          );
        }
      } catch (rollbackErr) {
        /* 되돌리기 실패가 원래 오류를 가리지 않게 둘 다 알린다 — 수동 복구용 경로 포함 */
        outcome =
          `되돌리기도 실패했습니다(${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}) — ` +
          `이전 DB: ${previousDbPath ?? "없음"}`;
      }
      throw new Error(
        `SQLCipher 복원 후 검증 실패 — ${outcome} (실패본: ${path.basename(failedPath)}): ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    /* 6. 보존본 권한 (RB-L1) — 옛 main 은 link·rename 으로 보존해 원래 DB 의 모드(umask 022 면 0644)를 물려받는다.
     *    교체 전에는 라이브 DB 와 같은 inode 이고 되돌리기는 그것을 제자리로 돌리므로, 사후 검증까지 끝난 지금만 바꾼다
     *    (실패 경로의 현재 DB 는 권한까지 그대로). chmod 실패는 경고만 남긴다 — 교체·검증은 끝났고, 보존본 권한은 복원 전
     *    라이브 DB 와 같아 새로 노출되는 것이 없다. 실패로 보고하면 끝난 교체를 운영자가 "안 됐다" 로 읽는다 */
    for (const kept of [previousDbPath, ...orphanSidecars]) {
      if (!kept) continue;
      try {
        chmodSync(kept, 0o600);
      } catch (chmodErr) {
        warn(
          `[RESTORE] 보존본 권한을 0600 으로 바꾸지 못했습니다 — 직접 chmod 600 하세요: ${kept} ` +
            `(${chmodErr instanceof Error ? chmodErr.message : String(chmodErr)})`,
        );
      }
    }
    return { rowCount, preRestoreBackup, previousDbPath, orphanSidecars };
  } finally {
    rmSync(stagedPath, { force: true }); /* swapIn 이 옮겼으면 이미 없다 */
    if (stagingDir) await rm(stagingDir, { recursive: true, force: true });
  }
}
