/**
 * CLI 종료 코드 정의 및 에러 분류 유틸리티
 * shell 스크립트 및 파이프라인에서 정확한 종료 상태를 전달하기 위함.
 */

/** CLI 실행 결과를 나타내는 종료 코드 */
export enum ExitCode {
  /** 정상 완료 */
  Success = 0,
  /** 핸들러 실행 중 발생한 일반 에러 (ToolResponse.isError 포함) */
  HandlerError = 1,
  /** Zod 스키마 검증 실패 (입력 문제) */
  InputError = 2,
  /** Qdrant/MinIO/SQLCipher/임베딩 서버 등 백엔드 연결 실패 */
  ConnectionError = 3,
  /** SIGINT (Ctrl+C) 등 사용자 중단 */
  Interrupted = 130,
}

/** UUID(8-4-4-4-12 hex, 소문자화 후 적용) — 메모리 ID 안의 숫자열이 포트로 오인되지 않도록 판정 전에 제거한다 */
const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
/**
 * Qdrant 포트(6333/6334) — `host:6333`·`:6334`·`port 6333` 처럼 포트 문맥 + 숫자 경계일 때만 매칭.
 * 따옴표 뒤 콜론(JSON `"count":6333`)과 앞뒤로 숫자가 이어지는 경우(16333, 63330)는 제외한다.
 */
const QDRANT_PORT_PATTERN = /(?:(?<!["']):|\bport\s*[:=]?\s*)633[34](?!\d)/;
/** MinIO 포트(9000) — QDRANT_PORT_PATTERN 과 같은 경계 규칙 */
const MINIO_PORT_PATTERN = /(?:(?<!["']):|\bport\s*[:=]?\s*)9000(?!\d)/;

/**
 * 에러 메시지를 분석하여 백엔드 연결 문제 여부를 판정한다.
 * `src/proxy.ts::classifyError` (204~262줄)의 로직을 참고하되,
 * SSH 관련 분류는 CLI에서는 불필요하므로 제외한다.
 * 오탐 방지: UUID 를 먼저 제거하고, 포트 번호는 포트 문맥(`:6333`, `port 9000`)과
 * 숫자 경계가 있을 때만 인정한다 — "메모리를 찾을 수 없습니다 (ID: …9000…)" 가 exit 3 이 되지 않게 한다.
 *
 * @param err - catch 된 에러 객체 또는 문자열
 * @returns Qdrant/MinIO/임베딩 서버/SQLCipher 또는 일반 네트워크 연결 실패이면 true
 */
export function classifyConnectionError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err);
  const msg = message.toLowerCase().replace(UUID_PATTERN, "<uuid>");

  // Qdrant 관련 (포트 6333/6334)
  if (msg.includes("qdrant") || QDRANT_PORT_PATTERN.test(msg)) {
    return true;
  }
  // 임베딩 서버 호출 실패 / 모델 로드 실패
  // (OpenAI 호환 프로바이더는 "OpenAI 호환 임베딩 요청 실패" 형태로 메시지를 만든다)
  if (
    msg.includes("embedding") ||
    msg.includes("임베딩") ||
    msg.includes("model not found")
  ) {
    return true;
  }
  // SQLCipher 복호화 실패
  if (
    msg.includes("sqlcipher") ||
    msg.includes("encryption") ||
    msg.includes("not a database")
  ) {
    return true;
  }
  // MinIO / S3 (포트 9000)
  if (msg.includes("minio") || MINIO_PORT_PATTERN.test(msg)) {
    return true;
  }
  // 일반 네트워크 연결 실패 (로컬호스트라도 서비스 down 상황 포함)
  // undici fetch 계열은 "fetch failed" / "TypeError: fetch failed" 로 노출됨
  if (
    msg.includes("connection refused") ||
    msg.includes("econnrefused") ||
    msg.includes("connection timed out") ||
    msg.includes("etimedout") ||
    msg.includes("connecttimeout") ||
    msg.includes("econnreset") ||
    msg.includes("enetunreach") ||
    msg.includes("no such host") ||
    msg.includes("getaddrinfo") ||
    msg.includes("fetch failed") ||
    msg.includes("enotfound")
  ) {
    return true;
  }
  return false;
}
