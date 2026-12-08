/**
 * stripEnrichmentMarkers 단위 테스트.
 * AI 풍부화 마커 블록 제거 동작을 5 가지 경계 케이스로 검증한다.
 *
 * generateEmbedding 자체는 외부 임베딩 서버/HuggingFace 의존이므로
 * 순수 함수 stripEnrichmentMarkers 만 단위 테스트한다.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { stripEnrichmentMarkers } from "../src/services/embeddingService.js";

test("케이스 1: 마커 없는 텍스트 → 그대로 반환 (idempotent)", () => {
  const input = "안녕하세요. 일반적인 메모 본문입니다.\n여러 줄도 포함됩니다.";
  assert.equal(stripEnrichmentMarkers(input), input);
});

test("케이스 2: 단일 마커 블록 → 정확히 제거 (앞뒤 공백 보존)", () => {
  const input =
    "본문 시작\n<!-- enrichment-start -->AI 요약 텍스트<!-- enrichment-end -->\n본문 끝";
  const expected = "본문 시작\n\n본문 끝";
  assert.equal(stripEnrichmentMarkers(input), expected);
});

test("케이스 3: 다중 마커 블록 → 모두 제거", () => {
  const input =
    "A<!-- enrichment-start -->요약1<!-- enrichment-end -->B" +
    "<!-- enrichment-start -->요약2<!-- enrichment-end -->C";
  const expected = "ABC";
  assert.equal(stripEnrichmentMarkers(input), expected);
});

test("케이스 4: 마커 멀티라인 컨텐츠 (개행 포함) → 정확히 제거", () => {
  const input = [
    "head",
    "<!-- enrichment-start -->",
    "line 1",
    "line 2",
    "line 3",
    "<!-- enrichment-end -->",
    "tail",
  ].join("\n");
  const expected = "head\n\ntail";
  assert.equal(stripEnrichmentMarkers(input), expected);
});

test("케이스 5: 마커가 비대칭 (start 만 / end 만) → 매칭 안됨, 원본 반환", () => {
  const onlyStart = "before <!-- enrichment-start --> dangling content";
  assert.equal(stripEnrichmentMarkers(onlyStart), onlyStart);

  const onlyEnd = "dangling content <!-- enrichment-end --> after";
  assert.equal(stripEnrichmentMarkers(onlyEnd), onlyEnd);
});
