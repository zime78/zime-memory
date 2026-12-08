/**
 * RF11 · C18 — daemon soft-delete purge 스케줄 결정·기동 회귀 테스트
 *
 * 결함(검증 RF11): daemon 의 purge 스케줄 비활성 결정(미설정 = 무기한 보존)을 지키는 테스트가 없어,
 * daemon.ts 에서 보존 기간에 `?? 30` 을 넣는 뮤테이션(M20)이 전체 스위트를 통과했다 — 그런 회귀가 들어오면
 * 미설정 환경에서 30일 자동 영구삭제가 되살아난다. 결정만 순수 함수로 뺀 뒤에도 daemon 이 결정을 소비하는 분기는
 * 테스트가 보지 않아, disabled 를 30일 purge 로 바꾸는 뮤테이션(MX-daemon30)과 enabled 인데 타이머를 켜지 않는
 * 뮤테이션(MX-daemon-never)이 전체 스위트를 통과했다(round-1 critic).
 *
 * 검증:
 *   - 순수 함수 planPurgeSchedule: 미설정 → disabled, 양의 정수 → enabled(24h), --no-purge → skipped,
 *     양의 정수가 아닌 숫자 → 거부
 *   - startPurgeScheduler(가짜 의존성): disabled → 타이머 0개 + 비활성 안내 1줄, enabled → 24시간 타이머 1개 +
 *     콜백이 그 보존 기간으로 SQLCipher·Qdrant purge 호출, skipped → 타이머·로그 0
 *   - 배선: runDaemon 은 startPurgeScheduler(planPurgeSchedule(opts, config.backup), 실제 의존성) 한 문장만 두고
 *     보존 기간을 직접 읽거나 purge 를 직접 부르거나 purge 안내 로그를 따로 찍지 않는다
 *   - 문서 계약: smoke T9.4 와 server README "배포 순서 2 절차" (3) 의 C18 기동 줄 정규식이 새 빌드의 두 로그
 *     (활성화·보존 N일 / 비활성)를 모두 세고, 보존 일수가 없는 이전 빌드 줄은 세지 않는다
 *
 * purgeSchedule.ts 는 env·config 를 import 하지 않으므로 이 테스트는 .env 를 읽지 않는다.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  planPurgeSchedule,
  startPurgeScheduler,
  PURGE_INTERVAL_MS,
  type PurgeSchedulerDeps,
} from "../src/cli/purgeSchedule.js";

test("RF11: 보존 기간 미설정 → purge 스케줄러를 켜지 않는다 (C18 무기한 보존, `?? 30` 재도입 차단)", () => {
  assert.deepEqual(planPurgeSchedule({}, { softDeleteRetentionDays: undefined }), { kind: "disabled" });
  assert.deepEqual(planPurgeSchedule({ skipPurge: false }, {}), { kind: "disabled" });
});

test("RF11: 양의 정수 보존 기간 → 그 일수로 24시간 간격 purge", () => {
  assert.equal(PURGE_INTERVAL_MS, 24 * 60 * 60 * 1000);
  for (const days of [1, 30, 365000]) {
    assert.deepEqual(planPurgeSchedule({}, { softDeleteRetentionDays: days }), {
      kind: "enabled",
      retentionDays: days,
      intervalMs: PURGE_INTERVAL_MS,
    });
  }
});

test("RF11: --no-purge(skipPurge) → 보존 기간과 무관하게 건너뛴다", () => {
  for (const days of [undefined, 30, 365000]) {
    assert.deepEqual(planPurgeSchedule({ skipPurge: true }, { softDeleteRetentionDays: days }), { kind: "skipped" });
  }
});

test("RF11: 양의 정수가 아닌 보존 기간은 스케줄 전에 거부한다 (0 = 휴지통 전체 purge 방지, 심층 방어)", () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.throws(() => planPurgeSchedule({}, { softDeleteRetentionDays: bad }), /보존 기간/, String(bad));
  }
});

/** 가짜 의존성이 기록한 호출 */
interface FakeCalls {
  intervals: Array<{ callback: () => Promise<void>; ms: number }>;
  sqlcipher: number[];
  qdrant: number[];
  info: string[];
  errors: string[];
}

/**
 * startPurgeScheduler 용 가짜 의존성을 만든다 — 타이머를 실제로 만들지 않고 콜백·간격·purge·로그 호출만 기록한다.
 *
 * @param opts - SQLCipher 준비 여부, 각 purge 가 돌려줄 건수, Qdrant purge 실패 주입
 * @returns 의존성, 호출 기록, setInterval 이 돌려주는 타이머 표식
 */
function fakeDeps(
  opts: { sqlcipherReady?: boolean; sqlcipherPurged?: number; qdrantPurged?: number; qdrantError?: Error } = {},
): { deps: PurgeSchedulerDeps<symbol>; calls: FakeCalls; timer: symbol } {
  const calls: FakeCalls = { intervals: [], sqlcipher: [], qdrant: [], info: [], errors: [] };
  const timer = Symbol("purge-timer");
  const deps: PurgeSchedulerDeps<symbol> = {
    setInterval: (callback, ms) => {
      calls.intervals.push({ callback, ms });
      return timer;
    },
    isSqlcipherReady: () => opts.sqlcipherReady ?? true,
    purgeSqlcipher: (days) => {
      calls.sqlcipher.push(days);
      return opts.sqlcipherPurged ?? 0;
    },
    purgeQdrant: async (days) => {
      calls.qdrant.push(days);
      if (opts.qdrantError) throw opts.qdrantError;
      return opts.qdrantPurged ?? 0;
    },
    info: (message) => {
      calls.info.push(message);
    },
    logError: (message, err) => {
      calls.errors.push(`${message} ${String(err)}`);
    },
  };
  return { deps, calls, timer };
}

/** 새 빌드의 C18 비활성 안내 줄 (README·smoke 가 세는 문자열) */
const DISABLED_LINE = "[DAEMON] soft-delete 자동 영구삭제 비활성 (SOFT_DELETE_RETENTION_DAYS 미설정 — 무기한 보존)";

test("RF11 기동: 미설정(disabled) → 타이머를 만들지 않고 비활성 안내 1줄만 남긴다 (MX-daemon30: 30일 purge 재도입 차단)", () => {
  const { deps, calls } = fakeDeps();
  const timer = startPurgeScheduler(planPurgeSchedule({}, { softDeleteRetentionDays: undefined }), deps);
  assert.equal(timer, null, "종료 때 정리할 타이머가 없어야 한다");
  assert.equal(calls.intervals.length, 0, "미설정이면 purge 타이머가 없어야 한다(무기한 보존)");
  assert.deepEqual(calls.sqlcipher, []);
  assert.deepEqual(calls.qdrant, []);
  assert.deepEqual(calls.info, [DISABLED_LINE]);
  assert.deepEqual(calls.errors, []);
});

test("RF11 기동: 양의 정수(enabled) → 24시간 타이머 1개, 콜백이 그 보존 기간으로 두 purge 를 부른다 (MX-daemon-never 차단)", async () => {
  for (const days of [1, 30, 365000]) {
    const { deps, calls, timer } = fakeDeps({ sqlcipherPurged: 2, qdrantPurged: 3 });
    const returned = startPurgeScheduler(planPurgeSchedule({}, { softDeleteRetentionDays: days }), deps);
    assert.equal(returned, timer, `${days}: daemon 이 종료 때 정리할 타이머를 돌려줘야 한다`);
    assert.equal(calls.intervals.length, 1, `${days}: 타이머는 정확히 1개`);
    assert.equal(calls.intervals[0].ms, 86_400_000, `${days}: 24시간 간격`);
    assert.deepEqual(calls.info, [`[DAEMON] soft-delete purge 스케줄러 활성화 (24시간 간격, 보존 ${days}일)`]);
    assert.deepEqual([calls.sqlcipher, calls.qdrant], [[], []], `${days}: 기동 시점에는 purge 하지 않는다`);
    await calls.intervals[0].callback();
    assert.deepEqual(calls.sqlcipher, [days], `${days}: SQLCipher purge 는 설정한 보존 기간으로`);
    assert.deepEqual(calls.qdrant, [days], `${days}: Qdrant purge 는 설정한 보존 기간으로`);
    assert.deepEqual(calls.info.slice(1), [
      "[PURGE] SQLCipher soft-delete 만료 2건 영구 삭제",
      "[PURGE] Qdrant soft-delete 만료 3건 영구 삭제",
    ]);
    assert.deepEqual(calls.errors, []);
  }
});

test("RF11 기동: SQLCipher 가 준비되지 않았으면 Qdrant 만 purge 하고, 지운 것이 없으면 purge 로그를 남기지 않는다", async () => {
  const { deps, calls } = fakeDeps({ sqlcipherReady: false });
  startPurgeScheduler(planPurgeSchedule({}, { softDeleteRetentionDays: 30 }), deps);
  await calls.intervals[0].callback();
  assert.deepEqual(calls.sqlcipher, []);
  assert.deepEqual(calls.qdrant, [30]);
  assert.equal(calls.info.length, 1, "기동 안내 1줄만 있어야 한다");
});

test("RF11 기동: purge 실패는 `[PURGE] 실패:` 오류 로그로 남기고 타이머 콜백 밖으로 던지지 않는다", async () => {
  const { deps, calls } = fakeDeps({ qdrantError: new Error("qdrant down") });
  startPurgeScheduler(planPurgeSchedule({}, { softDeleteRetentionDays: 30 }), deps);
  await calls.intervals[0].callback();
  assert.deepEqual(calls.errors, ["[PURGE] 실패: Error: qdrant down"]);
});

test("RF11 기동: --no-purge(skipped) → 타이머·로그 모두 없다", () => {
  for (const days of [undefined, 30]) {
    const { deps, calls } = fakeDeps();
    assert.equal(startPurgeScheduler(planPurgeSchedule({ skipPurge: true }, { softDeleteRetentionDays: days }), deps), null);
    assert.equal(calls.intervals.length, 0);
    assert.deepEqual(calls.info, []);
  }
});

test("RF11 배선: runDaemon 은 startPurgeScheduler(planPurgeSchedule(opts, config.backup), 실제 의존성) 한 문장으로만 purge 를 켠다", () => {
  const source = readFileSync(new URL("../src/cli/daemon.ts", import.meta.url), "utf8");
  const wiring =
    /const purgeTimer = startPurgeScheduler\(planPurgeSchedule\(opts, config\.backup\), \{\s*setInterval,\s*isSqlcipherReady,\s*purgeSqlcipher: purgeExpiredDeletes,\s*purgeQdrant: purgeExpiredQdrantDeletes,\s*info,\s*logError,\s*\}\);\s*if \(purgeTimer\) timers\.push\(purgeTimer\);/g;
  assert.equal(
    source.match(wiring)?.length ?? 0,
    1,
    "daemon.ts 는 purge 를 실제 setInterval·purge 함수·로거를 넘긴 startPurgeScheduler 한 문장으로만 켜고, 타이머를 종료 정리 목록에 넣어야 한다",
  );
  assert.equal(source.match(/planPurgeSchedule\(/g)?.length ?? 0, 1, "스케줄 결정은 한 곳에서만");
  assert.doesNotMatch(
    source,
    /softDeleteRetentionDays/,
    "daemon.ts 가 보존 기간을 직접 읽으면(예: `?? 30` 기본값) 스케줄 결정을 우회한다",
  );
  assert.doesNotMatch(source, /purgeExpired(Qdrant)?Deletes\(/, "daemon.ts 가 purge 를 직접 부르면 스케줄 결정을 우회한다");
  assert.doesNotMatch(
    source,
    /\[DAEMON\] soft-delete|\[PURGE\]/,
    "purge 기동·실행 로그는 startPurgeScheduler 만 찍는다(README·smoke 문서 계약의 단일 출처)",
  );
});
