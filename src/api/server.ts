/**
 * zime-memory-api 서버 진입점 (Stage 1.0 — API 게이트웨이 골격)
 *
 * Hono(@hono/zod-openapi) 기반. mac mini 컨테이너에서 부팅하며, 노트북 CLI 의
 * --remote 모드 및 mac mini CLI(추후 thin client 전환) 가 동일 endpoint 를 호출한다.
 *
 * 부팅 순서:
 *   1. envSchema 검증(config.ts) → ZIME_API_KEY 미설정 시 bearerAuth() 가 throw
 *   2. OpenAPIHono 앱 구성 + meta(/health,/version) 라우트 등록
 *   3. /openapi.json 자동 노출 (Stage 1.1+ tool 라우트 추가 시 자동 갱신)
 *   4. node-server 로 listen
 *   5. SIGTERM/SIGINT 시 graceful shutdown
 */

import "../env.js";
import { OpenAPIHono } from "@hono/zod-openapi";
import { serve } from "@hono/node-server";
import type { ServerType } from "@hono/node-server";
import { bodyLimit } from "hono/body-limit";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { config } from "../config.js";
import { info, error as logError, warn } from "../utils/logger.js";
import { bearerAuth } from "./middleware/auth.js";
import { registerMetaRoutes } from "./routes/health.js";
import { registerToolsRoutes } from "./routes/tools.js";

/**
 * package.json 에서 버전 한 번 로드 (모듈 init 시점, routes/health.ts 의 pkgVersion 패턴 재사용)
 * — OpenAPI info.version 하드코딩("0.1.0") 으로 인한 버전 3중 불일치(P2-5) 해소.
 *   dist/api/server.js → ../../package.json
 */
const pkgVersion: string = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "..", "..", "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/**
 * 빌드 식별자 (선택) — 이미지 빌드 시 `git describe` 등을 ZIME_BUILD_VERSION 으로 주입하면
 * OpenAPI description + 전 응답 헤더(X-Zime-Build-Version)로 노출되어 배포 코드 추적이 가능해진다 (P2-5).
 */
const buildVersion: string | undefined = process.env.ZIME_BUILD_VERSION;

/**
 * base64 팽창 계수 — 실제 base64 팽창은 정확히 4/3 ≈ 1.3333 이며(실측 검증: 55,979,602 B →
 * 74,639,472 B, 비 = 1.333333), JSON 봉투(필드명·description·tags) 여유를 포함해 1.34 로
 * 보수적으로 계산한다. 두 곳(TOOLS_BODY_LIMIT_BYTES 안내 메시지 계산)에 중복되던 매직넘버를 단일화.
 */
const BASE64_OVERHEAD_RATIO = 1.34;

/** bytes → MiB 내림 변환 — 반올림 안내를 믿고 경계값을 올리면 다시 413 이 나는 문제를 방지한다. */
const toMiB = (bytes: number): number => Math.floor(bytes / (1024 * 1024));

/**
 * 실효 파일 크기 상한(bytes)을 계산하는 순수 함수 — 413 안내 메시지 계산에 사용하며 단위 테스트로 검증한다.
 * `maxFileSize > 0`(명시 상한) 이면 `min(maxFileSize, bodyLimitBytes / BASE64_OVERHEAD_RATIO)`,
 * 그 외(0 또는 음수 = 무제한, `src/services/stores/fileOps.ts` 의 `maxSize > 0` 판정과 동일 의미)는
 * body limit 기준(÷BASE64_OVERHEAD_RATIO)만 적용한다.
 *
 * @param maxFileSize    MINIO_MAX_FILE_SIZE (bytes). 0 이하면 무제한으로 간주.
 * @param bodyLimitBytes ZIME_API_BODY_LIMIT_BYTES (bytes).
 * @returns 실효 파일 크기 상한 (bytes, 미반올림 — 표시 시 호출부에서 내림 처리한다)
 */
export function computeEffectiveFileLimitBytes(
  maxFileSize: number,
  bodyLimitBytes: number
): number {
  return maxFileSize > 0
    ? Math.min(maxFileSize, bodyLimitBytes / BASE64_OVERHEAD_RATIO)
    : bodyLimitBytes / BASE64_OVERHEAD_RATIO;
}

/**
 * /tools/* 요청 body 크기 상한 (P2-1) — `config.api.bodyLimitBytes`(env `ZIME_API_BODY_LIMIT_BYTES`,
 * 기본 80MB)를 사용한다. MinIO 파일이 fileData(base64, ×BASE64_OVERHEAD_RATIO 오버헤드)로 인라인
 * 전송되므로 실효 파일 상한은 `computeEffectiveFileLimitBytes()` 로, 둘 중 더 낮은 값이 적용된다.
 * 초과 시 힙에 올리기 전에 413 으로 거부해 대용량 페이로드로 인한 API 컨테이너 OOM 을 차단한다.
 */
const TOOLS_BODY_LIMIT_BYTES = config.api.bodyLimitBytes;

/**
 * 실효 파일 크기 상한 (bytes, 내림) — 413 에러 메시지 안내용.
 * 경계값 근처에서 반올림된 안내(예: "약 60MB")를 믿고 상한 근처 값을 올리면 base64 인코딩 +
 * JSON 봉투 오버헤드로 인해 다시 413 이 나는 문제를 막기 위해 내림 처리해 노출한다.
 */
const EFFECTIVE_FILE_LIMIT_BYTES = Math.floor(
  computeEffectiveFileLimitBytes(config.minio.maxFileSize, TOOLS_BODY_LIMIT_BYTES)
);

/** Hono 앱을 구성하여 반환한다. 테스트용으로 외부에서 호출 가능. */
export function createApp(): OpenAPIHono {
  const app = new OpenAPIHono();

  // 모든 경로에 Bearer 인증 적용 (health 포함 — 인증 우회 표면 차단)
  app.use("*", bearerAuth());

  // 빌드 식별 헤더 (P2-5) — ZIME_BUILD_VERSION 설정 시 전 응답에 부가.
  // bearerAuth 이후 등록이므로 미인증(401) 응답에는 노출되지 않는다.
  if (buildVersion) {
    app.use("*", async (c, next) => {
      await next();
      c.header("X-Zime-Build-Version", buildVersion);
    });
  }

  // /tools/* body 크기 상한 (P2-1) — 인증 통과 후·라우트 핸들러(c.req.json 파싱) 이전에 평가.
  // Content-Length 또는 스트림 누적이 maxSize 초과 시 413 payload_too_large 로 즉시 거부.
  app.use(
    "/tools/*",
    bodyLimit({
      maxSize: TOOLS_BODY_LIMIT_BYTES,
      onError: (c) =>
        c.json(
          {
            error: "payload_too_large",
            message: `요청 body 가 상한 ${TOOLS_BODY_LIMIT_BYTES} bytes(${toMiB(
              TOOLS_BODY_LIMIT_BYTES
            )}MB) 를 초과했습니다. base64 인라인 전송 오버헤드(×${BASE64_OVERHEAD_RATIO})를 감안하면 ` +
              `실효 파일 상한은 ${EFFECTIVE_FILE_LIMIT_BYTES} bytes(${toMiB(
                EFFECTIVE_FILE_LIMIT_BYTES
              )}MB) 입니다.`,
          },
          413
        ),
    })
  );

  // meta 라우트 (health/version)
  registerMetaRoutes(app);

  // 도구 라우트 (Stage 1.1 — read-only 화이트리스트)
  registerToolsRoutes(app);

  // OpenAPI 스펙 + Swagger UI 옵션
  // version 은 package.json 동적 참조 (P2-5 — "0.1.0" 하드코딩 제거), 빌드 식별자는 description 에 부가
  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "zime-memory-api",
      version: pkgVersion,
      description: `zime-memory CLI 가 호출하는 단일 API gateway (Stage 1.0)${
        buildVersion ? ` — build ${buildVersion}` : ""
      }`,
    },
  });

  // 인증 실패 외 미처리 에러는 500 으로
  app.onError((err, c) => {
    logError("[api] unhandled error:", err);
    return c.json(
      { error: "internal_error", message: err.message ?? "unknown" },
      500
    );
  });

  return app;
}

/**
 * 서버를 listen 하고 graceful shutdown 핸들러를 등록한다.
 * 주 진입점에서 호출 — `node dist/api/server.js` 또는 `npm run start:api`.
 */
export async function startServer(): Promise<void> {
  const app = createApp(); // bearerAuth() 가 ZIME_API_KEY 검증 → 미설정이면 여기서 throw

  // 안전백업 디렉터리 준비 (N2) — 컨테이너는 compose 가 /app/data 안 서비스별 경로를 준다.
  // 쓸 수 없으면 ERROR 로그만 남기고 기동은 계속한다 (시크릿 삭제·복원 전 안전백업만 실패).
  // 동적 import — 상단 import 블록 줄 번호(운영 문서 앵커 server.ts:102·115-133)를 유지한다.
  const { ensureSafetyBackupDir } = await import("../services/safetyService.js");
  if (await ensureSafetyBackupDir()) {
    info(`[api] 안전백업 디렉터리: ${config.backup.safetyBackupDir}`);
  }

  const server: ServerType = serve(
    {
      fetch: app.fetch,
      port: config.api.port,
      hostname: config.api.host,
    },
    (addr) => {
      info(
        `[api] zime-memory-api listening on http://${config.api.host}:${addr.port} (PID=${process.pid})`
      );
      info(`[api] OpenAPI: http://${config.api.host}:${addr.port}/openapi.json`);
    }
  );

  // graceful shutdown
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    info(`[api] ${signal} 수신 — graceful shutdown 진행`);
    server.close((err) => {
      if (err) {
        logError("[api] server.close 오류:", err);
        process.exit(1);
      }
      info("[api] 종료 완료");
      process.exit(0);
    });
    // 안전망: 10초 안 닫히면 강제 종료
    setTimeout(() => {
      warn("[api] graceful shutdown 타임아웃 10초 — 강제 종료");
      process.exit(1);
    }, 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

// 직접 실행된 경우(번들/단독 노드 실행)에만 자동 부팅
const invokedDirectly = (() => {
  const argv1 = process.argv[1] ?? "";
  return argv1.endsWith("server.js") || argv1.endsWith("server.ts");
})();
if (invokedDirectly) {
  startServer().catch((err) => {
    logError("[api] 부팅 실패:", err);
    process.exit(1);
  });
}
