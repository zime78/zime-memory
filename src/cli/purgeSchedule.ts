/**
 * soft-delete purge 스케줄 결정·기동 (C18 · RF11)
 *
 * daemon 이 24시간 주기 purge 타이머를 켤지 정하는 순수 함수(planPurgeSchedule)와, 그 결정대로 타이머를 만들고
 * 안내 로그를 찍는 함수(startPurgeScheduler)다. env·config·서비스 모듈을 import 하지 않고 타이머·purge·로거를
 * 주입받으므로, 테스트가 .env 를 읽지 않고 가짜 의존성으로 모든 분기를 직접 확인할 수 있다(test/purge-schedule.test.ts).
 *
 * C18(사용자 결정): SOFT_DELETE_RETENTION_DAYS 미설정 = 자동 영구삭제 없음(무기한 보존).
 * 여기서 보존 기간에 기본값(예: `?? 30`)을 넣으면 미설정 환경에서 30일 purge 가 되살아난다.
 * 기동 안내 로그 두 줄(활성화·보존 N일 / 비활성)은 server README "배포 순서 2 절차" (3)·smoke T9.4 가 센다 —
 * 문구를 바꾸면 두 곳의 정규식도 함께 바꾼다(문서 계약 테스트가 대조한다).
 */

/** purge 주기 (24시간, ms) */
export const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** purge 스케줄 결정 결과 */
export type PurgeSchedulePlan =
  /** `--no-purge` — 스케줄러도 안내 로그도 없다 */
  | { kind: "skipped" }
  /** 보존 기간 미설정 — 스케줄러를 켜지 않는다(무기한 보존) */
  | { kind: "disabled" }
  /** 보존 기간 명시 — 그 일수로 24시간마다 purge 한다 */
  | { kind: "enabled"; retentionDays: number; intervalMs: number };

/**
 * daemon 옵션과 백업 설정으로 soft-delete purge 스케줄을 정한다.
 *
 * 보존 기간은 config(src/config.ts)가 이미 양의 정수만 통과시키지만, 그 밖의 숫자(0·음수·소수·NaN)가
 * 들어오면 cutoff 가 현재 이후가 되거나 계산이 깨져 휴지통 전체가 지워질 수 있으므로 스케줄 전에 거부한다(심층 방어).
 *
 * @param opts - daemon 옵션 (`skipPurge` = `--no-purge`)
 * @param backup - 백업 설정 (`config.backup` 을 그대로 넘긴다 — 호출부에서 보존 기간을 가공하지 않는다)
 * @returns 스케줄 결정
 * @throws 보존 기간이 양의 정수가 아닐 때
 */
export function planPurgeSchedule(
  opts: { readonly skipPurge?: boolean },
  backup: { readonly softDeleteRetentionDays?: number | undefined },
): PurgeSchedulePlan {
  if (opts.skipPurge) return { kind: "skipped" };
  const retentionDays = backup.softDeleteRetentionDays;
  if (retentionDays === undefined) return { kind: "disabled" };
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error(`soft-delete 보존 기간은 양의 정수(일)여야 합니다: ${String(retentionDays)}`);
  }
  return { kind: "enabled", retentionDays, intervalMs: PURGE_INTERVAL_MS };
}

/**
 * purge 스케줄러가 쓰는 의존성 — daemon.ts 가 실제 구현을 넘기고 테스트는 가짜를 넘긴다(RF11).
 *
 * @typeParam Timer - setInterval 이 돌려주는 타이머 핸들 (daemon: NodeJS.Timeout)
 */
export interface PurgeSchedulerDeps<Timer> {
  /** 주기 타이머 생성 (daemon: 전역 setInterval) */
  readonly setInterval: (callback: () => Promise<void>, ms: number) => Timer;
  /** secrets store(SQLCipher) 연결 준비 여부 */
  readonly isSqlcipherReady: () => boolean;
  /** SQLCipher soft-delete 만료분 영구 삭제 — 지운 건수 */
  readonly purgeSqlcipher: (retentionDays: number) => number;
  /** Qdrant soft-delete 만료분 영구 삭제 — 지운 건수 */
  readonly purgeQdrant: (retentionDays: number) => Promise<number>;
  /** 정보 로그 */
  readonly info: (message: string) => void;
  /** 오류 로그 */
  readonly logError: (message: string, err: unknown) => void;
}

/**
 * purge 스케줄 결정대로 24시간 주기 purge 타이머를 만들고 기동 안내 로그를 남긴다.
 *
 * - disabled(보존 기간 미설정): 타이머 없이 비활성 안내 1줄 — 무기한 보존(C18)
 * - enabled: 결정된 보존 기간·간격으로 타이머 1개. 콜백은 SQLCipher(준비됐을 때만) → Qdrant 순서로 purge 하고,
 *   실패는 오류 로그로만 남긴다(타이머 콜백 밖으로 던지지 않는다)
 * - skipped(`--no-purge`): 타이머도 로그도 없다
 *
 * @param plan - planPurgeSchedule 결과
 * @param deps - 타이머·purge·로거 의존성
 * @returns 만든 타이머(daemon 이 종료 때 정리한다), 만들지 않았으면 null
 */
export function startPurgeScheduler<Timer>(plan: PurgeSchedulePlan, deps: PurgeSchedulerDeps<Timer>): Timer | null {
  if (plan.kind === "disabled") {
    deps.info("[DAEMON] soft-delete 자동 영구삭제 비활성 (SOFT_DELETE_RETENTION_DAYS 미설정 — 무기한 보존)");
    return null;
  }
  if (plan.kind !== "enabled") return null;
  const { retentionDays } = plan;
  const timer = deps.setInterval(async () => {
    try {
      if (deps.isSqlcipherReady()) {
        const purged = deps.purgeSqlcipher(retentionDays);
        if (purged > 0) deps.info(`[PURGE] SQLCipher soft-delete 만료 ${purged}건 영구 삭제`);
      }
      const qdrantPurged = await deps.purgeQdrant(retentionDays);
      if (qdrantPurged > 0) deps.info(`[PURGE] Qdrant soft-delete 만료 ${qdrantPurged}건 영구 삭제`);
    } catch (err) {
      deps.logError("[PURGE] 실패:", err);
    }
  }, plan.intervalMs);
  deps.info(`[DAEMON] soft-delete purge 스케줄러 활성화 (24시간 간격, 보존 ${retentionDays}일)`);
  return timer;
}
