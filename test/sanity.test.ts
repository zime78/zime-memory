/**
 * 테스트 인프라 sanity check.
 * node --test + tsx ESM 로더가 정상 동작하는지 확인하는 baseline 테스트.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

test("node:test 인프라 동작 확인", () => {
  assert.equal(1 + 1, 2);
});

test("TypeScript 타입 체크 통과 (tsx 로더)", () => {
  const sample: { name: string; value: number } = { name: "ok", value: 42 };
  assert.equal(sample.name, "ok");
  assert.equal(sample.value, 42);
});
