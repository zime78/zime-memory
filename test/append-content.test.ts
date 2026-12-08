/**
 * memoryUpdateSchema —`appendContent` 옵션 검증 테스트.
 *
 * §A.2 PR-2 (AI enrichment 전환 계획) 의 일부.
 * memoryUpdate 핸들러는 Qdrant 의존이라 통합 테스트는 별도 PR 에서 수행.
 * 본 테스트는 zod schema 가 다음 5 케이스를 정확히 처리하는지 확인한다:
 *   1. content + appendContent 동시 → 거부 (상호배타 refine)
 *   2. appendContent 만 → 통과
 *   3. content 만 → 통과
 *   4. id 만 → 거부 (id 외 최소 1개 수정 필드 필요)
 *   5. id + appendContent="" → 거부 (min(1) 제약)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { memoryUpdateSchema } from "../src/tools/memoryUpdate.js";

const VALID_UUID = "11111111-2222-3333-4444-555555555555";

test("content 와 appendContent 동시 지정 시 schema 가 거부한다", () => {
  const result = memoryUpdateSchema.safeParse({
    id: VALID_UUID,
    content: "new body",
    appendContent: "extra",
  });
  assert.equal(result.success, false);
  if (!result.success) {
    const messages = result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /동시에 사용할 수 없습니다/);
  }
});

test("appendContent 단독 사용은 schema 를 통과한다", () => {
  const result = memoryUpdateSchema.safeParse({
    id: VALID_UUID,
    appendContent: "appended line",
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.appendContent, "appended line");
    assert.equal(result.data.content, undefined);
  }
});

test("content 단독 사용은 schema 를 통과한다", () => {
  const result = memoryUpdateSchema.safeParse({
    id: VALID_UUID,
    content: "replaced body",
  });
  assert.equal(result.success, true);
  if (result.success) {
    assert.equal(result.data.content, "replaced body");
    assert.equal(result.data.appendContent, undefined);
  }
});

test("id 만 전달하면 'id 외 최소 1개 수정 필드' refine 에서 거부된다", () => {
  const result = memoryUpdateSchema.safeParse({
    id: VALID_UUID,
  });
  assert.equal(result.success, false);
  if (!result.success) {
    const messages = result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /최소 하나의 수정 필드/);
  }
});

test("appendContent='' 빈 문자열은 min(1) 제약에서 거부된다", () => {
  const result = memoryUpdateSchema.safeParse({
    id: VALID_UUID,
    appendContent: "",
  });
  assert.equal(result.success, false);
  if (!result.success) {
    const messages = result.error.issues.map((i) => i.message).join(" | ");
    assert.match(messages, /추가할 내용은 비어있을 수 없습니다/);
  }
});
