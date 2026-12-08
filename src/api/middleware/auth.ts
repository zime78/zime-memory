/**
 * Bearer 토큰 인증 미들웨어 (Stage 1.0)
 *
 * 환경변수 `ZIME_API_KEY` 와 요청 `Authorization: Bearer <key>` 헤더를
 * timing-safe 비교한다. 헤더 누락·키 불일치 시 401 반환.
 *
 * Tailscale + 단일 API 키 운영을 전제로 함. mTLS 등 더 강한 인증은
 * 추후 단계에서 미들웨어를 추가하여 확장 가능.
 */

import type { Context, Next } from "hono";
import { timingSafeEqual } from "crypto";
import { config } from "../../config.js";
import { warn } from "../../utils/logger.js";

/** 두 문자열을 timing-safe 하게 비교한다. 길이 다르면 false. */
function safeCompare(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Bearer 인증 미들웨어 팩토리.
 * 부팅 시점에 `config.api.key` 를 한 번만 읽어 두고 매 요청 비교한다.
 *
 * @throws config.api.key 미설정 시 즉시 throw — server.ts 가 부팅을 중단해야 한다.
 */
export function bearerAuth() {
  const expected = config.api.key;
  if (!expected || expected.length < 16) {
    throw new Error(
      "ZIME_API_KEY 가 미설정이거나 16자 미만입니다. " +
        "API 서버 부팅을 거부합니다 (인증 우회 방지). " +
        "openssl rand -hex 32 로 생성해 주세요."
    );
  }

  return async (c: Context, next: Next): Promise<Response | void> => {
    const header = c.req.header("authorization") ?? c.req.header("Authorization");
    if (!header || !header.startsWith("Bearer ")) {
      warn(`[api-auth] missing/invalid Authorization header from ${c.req.header("x-forwarded-for") ?? "unknown"}`);
      return c.json({ error: "unauthorized", reason: "missing_bearer" }, 401);
    }
    const presented = header.slice("Bearer ".length).trim();
    if (!safeCompare(presented, expected)) {
      warn(`[api-auth] invalid bearer key from ${c.req.header("x-forwarded-for") ?? "unknown"}`);
      return c.json({ error: "unauthorized", reason: "invalid_key" }, 401);
    }
    await next();
  };
}
