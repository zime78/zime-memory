/**
 * health / version 라우트 (Stage 1.0)
 *
 * - `GET /health`  : 서버 가동 여부 + uptime + 호스트 식별 (단순 liveness)
 * - `GET /version` : 패키지 버전, Node 런타임, 빌드 시각
 *
 * 추후 Stage 1.1 부터는 의존 DB 의 ping 결과를 health 에 추가한다.
 */

import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import { hostname } from "os";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

/** package.json 에서 버전 한 번 로드 (모듈 init 시점) */
const pkgVersion: string = (() => {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, "..", "..", "..", "package.json");
    const raw = readFileSync(pkgPath, "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

/** 서버 부팅 시각 (uptime 계산용) */
const bootTime = Date.now();

const HealthResponse = z.object({
  status: z.literal("ok"),
  host: z.string(),
  uptimeSec: z.number(),
  bootTime: z.string(),
});

const VersionResponse = z.object({
  version: z.string(),
  node: z.string(),
  platform: z.string(),
  arch: z.string(),
  /** 빌드 식별자 (env ZIME_BUILD_VERSION 설정 시에만 포함 — 배포 추적용) */
  build: z.string().optional(),
});

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  tags: ["meta"],
  summary: "Liveness probe",
  responses: {
    200: {
      description: "서버 정상 가동",
      content: { "application/json": { schema: HealthResponse } },
    },
  },
});

const versionRoute = createRoute({
  method: "get",
  path: "/version",
  tags: ["meta"],
  summary: "패키지/런타임 버전 정보",
  responses: {
    200: {
      description: "버전 정보",
      content: { "application/json": { schema: VersionResponse } },
    },
  },
});

/** /health 와 /version 을 등록한 OpenAPI 라우터를 반환한다. */
export function registerMetaRoutes(app: OpenAPIHono): void {
  app.openapi(healthRoute, (c) =>
    c.json(
      {
        status: "ok" as const,
        host: hostname(),
        uptimeSec: Math.floor((Date.now() - bootTime) / 1000),
        bootTime: new Date(bootTime).toISOString(),
      },
      200
    )
  );

  app.openapi(versionRoute, (c) =>
    c.json(
      {
        version: pkgVersion,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        // 빌드 식별자: env ZIME_BUILD_VERSION 이 설정된 경우에만 응답에 포함
        ...(process.env["ZIME_BUILD_VERSION"]
          ? { build: process.env["ZIME_BUILD_VERSION"] }
          : {}),
      },
      200
    )
  );
}
