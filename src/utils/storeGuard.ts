import type { MemoryStore } from "../types/index.js";

/**
 * 요청 store 와 메모리의 실제 store 가 다를 때 던지는 오류 (D8).
 * 클라이언트 입력 문제이므로 핸들러가 `instanceof` 로 구분해 errorResponse(exit 1)로 돌려준다 —
 * 그대로 던지면 API 가 HTTP 500 `handler_threw` 로 내보낸다. 메시지 형식은 기존과 같다.
 */
export class StoreMismatchError extends Error {
  constructor(requestedStore: MemoryStore, actualStore: MemoryStore) {
    super(`store mismatch: requested=${requestedStore}, actual=${actualStore}`);
    this.name = "StoreMismatchError";
  }
}

export function payloadStore(payload: Record<string, unknown> | null | undefined): MemoryStore {
  const store = payload?.store;
  if (store === "images" || store === "files" || store === "secrets") return store;
  return "general";
}

/**
 * payload 의 store 가 요청 store 와 같은지 확인한다.
 *
 * @param payload - 메모리 payload (store 가 없으면 general)
 * @param requestedStore - 요청 store
 * @throws StoreMismatchError 다르면
 */
export function assertStoreMatches(
  payload: Record<string, unknown> | null | undefined,
  requestedStore: MemoryStore,
): void {
  const actual = payloadStore(payload);
  if (actual !== requestedStore) {
    throw new StoreMismatchError(requestedStore, actual);
  }
}
