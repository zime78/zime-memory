#!/usr/bin/env node
/**
 * zime-memory CLI 엔트리
 * toolRegistry 의 22개 도구를 commander 하위 커맨드로 자동 노출한다.
 * MCP 서버(`src/index.ts`)와 공존하도록 독립 실행 파일로 빌드된다.
 */

// dotenv 로드 — config.ts 가 process.env 를 읽기 전에 반드시 선행해야 한다.
import "../env.js";
import { tmark } from "../utils/timing.js";
tmark("main.ts:start");

import { Command, InvalidArgumentError } from "commander";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { toolRegistry } from "../tools/registry.js";
import { registerTools } from "./adapter.js";
import { registerQueueCommands } from "./queueStatus.js";
import { ExitCode } from "./exitCodes.js";
import { setRemoteForceOn, setRemoteForceOff } from "./remoteClient.js";

/** package.json 의 version 을 런타임에 읽는다 (import assertion 회피) */
function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/cli/main.js → ../../package.json
    const pkgPath = resolve(here, "..", "..", "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** setInterval 이 받는 최대 지연(ms) — 넘으면 Node 가 1ms 로 바꿔 백업이 쉬지 않고 반복된다 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** 자동 백업 최소 간격(ms, 1분) — 더 짧으면(예: `1e-9` 시간 ≈ 0.0036ms → Node 가 1ms 로 올림) 백업이 쉬지 않고 반복된다 */
const MIN_BACKUP_INTERVAL_MS = 60_000;

/**
 * `daemon --interval-hours <n>` 값 파서 — 양의 유한 숫자(시간)이면서 1분 이상·타이머 한계 이하만 받는다.
 * 과거 parseFloat 는 `abc` 를 NaN 으로 통과시켜 자동 백업이 조용히 꺼졌고(runDaemon 의 falsy 판정),
 * 음수·setInterval 한계 초과 값은 Node 가 지연을 1ms 로 바꿔 백업이 쉬지 않고 반복된다.
 * 1분 미만의 작은 양수(`1e-9`·`0.01`=36초)도 백업이 거의 쉬지 않고 반복되므로 거부한다.
 * 지연은 runDaemon 과 같은 식(hours * 60 * 60 * 1000)으로 계산해 실제 setInterval 값 기준으로 판정한다.
 * commander `InvalidArgumentError` 를 던져 exitOverride 경로에서 입력 오류(exit 2)로 끝낸다.
 *
 * @param value - 옵션 값 문자열
 * @returns 검증된 백업 간격(시간)
 */
function parseIntervalHours(value: string): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new InvalidArgumentError(
      "양의 숫자(시간)여야 합니다 — 자동 백업을 끄려면 --no-backup 을 사용하세요.",
    );
  }
  const delayMs = hours * 60 * 60 * 1000;
  if (delayMs < MIN_BACKUP_INTERVAL_MS) {
    throw new InvalidArgumentError(
      "최소 1분(약 0.0167시간) 이상이어야 합니다 — 더 짧은 간격은 백업을 쉬지 않고 반복합니다.",
    );
  }
  if (delayMs > MAX_TIMER_DELAY_MS) {
    throw new InvalidArgumentError(
      `최대 약 ${Math.floor(MAX_TIMER_DELAY_MS / 3_600_000)}시간까지 지정할 수 있습니다 (타이머 한계 약 24.8일).`,
    );
  }
  return hours;
}

async function main(): Promise<void> {
  const program = new Command();

  program
    .name("zime-memory")
    .description("Qdrant+MinIO+SQLCipher 하이브리드 개인 메모리 CLI")
    .version(readPackageVersion())
    .option("--json", "결과를 JSON 으로 출력 (root-level 위치 권장: zime-memory --json <cmd>)")
    .option("-q, --quiet", "핵심 필드만 출력")
    .option("--field <path>", "점 경로로 값 추출 (예: memories.0.id)")
    .option("--compact", "JSON compact 출력 (1줄)")
    .option("--remote", "mac mini API 모드 강제 활성화 (env ZIME_REMOTE 우선)")
    .option("--no-remote", "API 모드 강제 OFF (env 우선순위 무시)")
    .enablePositionalOptions();

  // commander 파싱 오류(알 수 없는 옵션·옵션 값 누락·잘못된 선택지·알 수 없는 명령·인자 없음 등)는
  // 문서의 종료 코드 규약대로 입력 오류 exit 2 로 끝낸다 — commander 기본값은 exit 1 이다.
  // 도움말·버전 출력(CommanderError.exitCode 0)은 exit 0. 메시지·도움말은 commander 가 이미 출력했다.
  // 하위 명령은 program.command() 시점에 _exitCallback 을 복사(copyInheritedSettings)하므로
  // registerTools·registerQueueCommands·daemon 등록보다 먼저 설정해야 상속된다.
  // 콜백이 곧바로 종료하므로 CommanderError 가 main().catch(→ exit 1)까지 전파되지 않는다.
  program.exitOverride((err) => {
    process.exit(err.exitCode === 0 ? ExitCode.Success : ExitCode.InputError);
  });

  // (P2-2) --json 이름 충돌 안내 — 서브커맨드 위치의 --json <src> 는 JSON "입력" 옵션
  // (--input <src>)의 deprecated 별칭이므로, JSON "출력" 플래그는 root-level 위치를 안내한다.
  program.addHelpText(
    "after",
    [
      "",
      "JSON 출력은 root-level 위치(zime-memory --json <cmd>)만 공식 지원됩니다.",
      "서브커맨드 위치의 --json <src> 는 JSON 입력 옵션의 deprecated 별칭입니다 — --input <src> 를 사용하세요.",
      "(값 없이 `zime-memory <cmd> --json` 으로 쓴 경우에는 JSON 출력 플래그로 동작합니다)",
    ].join("\n"),
  );

  // 모든 서브커맨드 진입 전: --remote / --no-remote 글로벌 플래그를 remoteClient 에 반영한다.
  // commander 의 --no-<flag> 패턴은 opts.remote === false 로 평가된다.
  program.hook("preAction", () => {
    const opts = program.opts() as { remote?: boolean };
    if (opts.remote === true) setRemoteForceOn(true);
    if (opts.remote === false) setRemoteForceOff(true);
  });

  registerTools(program, toolRegistry);

  // queue 서브커맨드: 통합 작업 큐 운영 (Phase 3 jobQueue)
  // status/list/dlq/retry/flush 5 개 sub-action 제공.
  registerQueueCommands(program);

  // daemon 서브커맨드: 주기 스케줄러 (TTL/백업/purge/캐시)
  program
    .command("daemon")
    .description("주기 스케줄러를 기동하는 장기 실행 데몬 (TTL/백업/purge/캐시)")
    .option("--interval-hours <n>", "자동 백업 간격 (시간, 최소 1분≈0.0167 ~ 최대 약 596)", parseIntervalHours, 6)
    .option("--no-backup", "자동 백업 건너뛰기")
    .option("--no-ttl", "TTL cleanup 건너뛰기")
    .option("--no-purge", "soft-delete purge 건너뛰기")
    .option("--no-cache", "캐시 pruning 건너뛰기")
    .action(async (opts: {
      intervalHours: number;
      backup: boolean;
      ttl: boolean;
      purge: boolean;
      cache: boolean;
    }) => {
      const { runDaemon } = await import("./daemon.js");
      await runDaemon({
        intervalHours: opts.intervalHours,
        skipBackup: !opts.backup,
        skipTtl: !opts.ttl,
        skipPurge: !opts.purge,
        skipCache: !opts.cache,
      });
    });

  // 데몬은 자체 SIGINT 처리 → 전역 핸들러는 daemon 이외 서브커맨드용
  // commander 가 action 에 들어가기 전까지는 SIGINT 를 바로 종료로 처리
  const isDaemon = process.argv.includes("daemon");
  if (!isDaemon) {
    process.on("SIGINT", () => process.exit(ExitCode.Interrupted));
  }

  await program.parseAsync(process.argv);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[zime-memory] ${msg}\n`);
  process.exit(ExitCode.HandlerError);
});
