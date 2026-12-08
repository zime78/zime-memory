/**
 * 도구 호출 라우트 (Stage 1.2 — Read + Write 엔드포인트)
 *
 * 단일 generic endpoint `POST /tools/:name` 이 toolRegistry 의 22개 도구 모두를 노출한다.
 * Stage 1.1 의 read-only 화이트리스트 게이트는 제거되었고, 이제 모든 도구가 호출 가능.
 *
 *   Stage 1.1 (이전) — read-only 10개만 허용
 *   Stage 1.2 (현재) — 22개 전체 허용 (write 포함)
 *
 * 요청/응답 형식:
 *   POST /tools/:name
 *   Body : 해당 도구의 Zod 스키마에 맞는 JSON 객체 (binary 는 fileData=base64 으로 인라인)
 *   Resp : { content: [{type:"text", text:string}], isError?:boolean }
 *          (utils/response.ts 의 ToolResponse 와 동일 — 직결 모드와 1:1 일치)
 *
 * 보안 노트:
 *   memory_hard_purge / memory_reindex 는 핸들러 자체가 confirm 문자열을 요구하므로
 *   API 단에서 추가 게이트 불필요. memory_backup --remoteBackup 은 SSH 백업 경로를
 *   타고 외부 호스트에 도달하므로 Stage 1.5 daemon 통합 시 별도 검토.
 *
 * @hono/zod-openapi 의 strict 타입 매칭이 다중 좁은-리터럴 응답 코드와 충돌하므로
 * 본 라우트는 plain Hono `app.post()` 로 작성한다. (외부 클라이언트 codegen 도입 시 보강)
 */

import type { OpenAPIHono } from "@hono/zod-openapi";
import { toolRegistry, type ToolDefinition } from "../../tools/registry.js";
import type { ToolResponse } from "../../utils/response.js";
import { warn, info } from "../../utils/logger.js";
import { FileSizeExceededError } from "../../services/stores/fileOps.js";

/** 핸들러 catch 블록이 반환할 HTTP 응답 매핑 결과 */
export interface HandlerErrorMapping {
  status: 413 | 500;
  body: Record<string, unknown>;
}

/**
 * 도구 핸들러에서 throw 된 예외를 HTTP 응답으로 매핑한다.
 * `FileSizeExceededError`(images/files store 업로드 시 파일 크기 초과)는 413 로,
 * server.ts 의 body-limit 미들웨어가 쓰는 `payload_too_large` 코드와 형태를 맞춰 응답한다.
 * 그 외 예외는 기존과 동일하게 500 `internal_error`/`handler_threw` 로 매핑한다(동작 변화 없음).
 * Hono 앱 없이도 단위 테스트 가능하도록 순수 함수로 분리했다.
 */
export function mapHandlerError(err: unknown): HandlerErrorMapping {
  const msg = err instanceof Error ? err.message : String(err);

  if (err instanceof FileSizeExceededError) {
    return {
      status: 413,
      body: {
        error: "payload_too_large",
        message: msg,
      },
    };
  }

  return {
    status: 500,
    body: {
      error: "internal_error",
      reason: "handler_threw",
      message: msg,
    },
  };
}

function hasRemoteFilePath(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    Object.prototype.hasOwnProperty.call(body, "filePath") &&
    (body as { filePath?: unknown }).filePath !== undefined
  );
}

/** /tools/:name 라우트를 등록한다. 두 번째 인자는 라우트 단위 테스트용 도구 주입 지점이다. */
export function registerToolsRoutes(
  app: OpenAPIHono,
  tools: ToolDefinition[] = toolRegistry,
): void {
  const toolByName: Map<string, ToolDefinition> = new Map(
    tools.map((tool) => [tool.name, tool]),
  );

  app.post("/tools/:name", async (c) => {
    const name = c.req.param("name");
    const tool = toolByName.get(name);
    if (!tool) {
      return c.json(
        { error: "not_found", reason: "unknown_tool", message: `도구 '${name}' 미등록` },
        404
      );
    }
    const rawBody = await c.req.text();
    let body: unknown = {};
    if (rawBody !== "") {
      try {
        body = JSON.parse(rawBody) as unknown;
      } catch {
        warn(`[api-tools] ${name} JSON 파싱 실패`);
        return c.json(
          {
            error: "bad_request",
            reason: "invalid_json",
            message: "요청 body가 올바른 JSON이 아닙니다.",
          },
          400,
        );
      }
    }

    if (hasRemoteFilePath(body)) {
      warn(`[api-tools] ${name} filePath 입력 거부`);
      return c.json(
        {
          error: "bad_request",
          reason: "remote_file_path_forbidden",
          message: "remote/API mode에서는 filePath를 사용할 수 없습니다. fileData(base64)를 사용하세요.",
        },
        400
      );
    }

    const parsed = await tool.schema.safeParseAsync(body);
    if (!parsed.success) {
      warn(`[api-tools] ${name} 입력 검증 실패: ${parsed.error.message}`);
      return c.json(
        {
          error: "bad_request",
          reason: "schema_validation",
          message: parsed.error.message,
          details: parsed.error.flatten(),
        },
        400
      );
    }

    try {
      const startedAt = Date.now();
      const resp = (await tool.handler(parsed.data)) as ToolResponse;
      const elapsed = Date.now() - startedAt;
      info(
        `[api-tools] ${name} 응답 OK (${elapsed}ms, isError=${resp.isError ? "true" : "false"})`
      );
      return c.json(resp, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warn(`[api-tools] ${name} 핸들러 오류: ${msg}`);
      const { status, body } = mapHandlerError(err);
      return c.json(body, status);
    }
  });
}
