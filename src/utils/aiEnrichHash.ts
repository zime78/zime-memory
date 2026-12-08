/**
 * ai_enrich idempotency hash 계산기 (§A.3 PR-3).
 *
 * P7 패치 — content_hash 도 enrichment marker 사이를 제외해 양방향 백링크 보강 시
 * cycle 을 방지한다. 같은 부모 + 같은 원본 본문(풍부화 섹션 제외) → 동일 idempotencyKey →
 * jobQueue 의 (memoryId, kind) merge dedup 으로 중복 enqueue 차단.
 *
 * PR-1 (feat/embedding-marker) 의 `stripEnrichmentMarkers` 가 머지되면 본 inline 함수를
 * 해당 export 로 교체한다 (cleanup PR). 본 PR 은 PR-1 의존을 끊고 자립.
 */
import { createHash } from "node:crypto";

/**
 * AI 풍부화 섹션 marker — PR-1 (`embeddingService.stripEnrichmentMarkers`) 와 동일 토큰.
 * 본문 안에 들어있는 `<!-- enrichment-start -->...<!-- enrichment-end -->` 블록은
 * idempotencyKey 계산에서 제외된다 (cycle 가드).
 *
 * 두 marker 가 동일해야 PR-1 의 임베딩 strip 과 PR-3 의 hash strip 이 같은 토큰을
 * 인식하여 phase 3 통합 시 cycle 방지 정합성이 유지된다 (verifier HIGH issue 정합).
 */
const ENRICH_START_MARKER = "<!-- enrichment-start -->";
const ENRICH_END_MARKER = "<!-- enrichment-end -->";

/**
 * 본문에서 enrichment marker 사이의 모든 블록을 제거한다 (다중 블록 안전).
 *
 * - 짝이 맞지 않는(end 만 있고 start 가 없는) 경우 원본 그대로 반환 — 안전 fallback
 * - 짝이 맞으면 start ~ end 까지 통째로 제거 (marker 자체 포함)
 * - 두 marker 사이의 어떤 변경도 idempotencyKey 에 영향 주지 않는다 → 양방향 cycle 방지
 *
 * @param content 메모리 원본 본문
 * @returns marker 사이가 제거된 stripped 본문
 */
function stripEnrichmentMarkersInline(content: string): string {
  let result = content;
  while (true) {
    const startIdx = result.indexOf(ENRICH_START_MARKER);
    if (startIdx === -1) break;
    const endIdx = result.indexOf(ENRICH_END_MARKER, startIdx + ENRICH_START_MARKER.length);
    if (endIdx === -1) break;
    const before = result.slice(0, startIdx);
    const after = result.slice(endIdx + ENRICH_END_MARKER.length);
    result = before + after;
  }
  return result;
}

/**
 * 부모 ID + 원본 content (enrichment 섹션 제외) 로 sha256 hex 를 계산한다.
 * 동일 부모 + 동일 원본 → 동일 key → jobQueue 의 (memoryId, kind) dedup 으로 중복 enqueue 차단.
 *
 * @param memoryId 풍부화 대상 부모 메모리 UUID
 * @param content 원본 본문 (marker 사이 제외 후 hash 입력)
 * @returns sha256 hex (64 hex chars)
 */
export function computeAiEnrichIdempotencyKey(memoryId: string, content: string): string {
  const stripped = stripEnrichmentMarkersInline(content);
  return createHash("sha256").update(`${memoryId}\n${stripped}`).digest("hex");
}
