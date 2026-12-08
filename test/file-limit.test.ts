/**
 * computeEffectiveFileLimitBytes 단위 테스트 (코드 리뷰 지적 #2 반영).
 * 413 안내 메시지가 사용하는 실효 파일 상한 계산이 fileOps.ts 의
 * `maxSize > 0 && ...` 분기 의미(0/음수 = 무제한)와 일치하는지, 그리고
 * 경계값에서 반올림(60MB)이 아닌 내림(59MiB)으로 노출되는지 검증한다.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { computeEffectiveFileLimitBytes } from "../src/api/server.js";

const MiB = 1024 * 1024;

test("maxFileSize 가 body 기준보다 작으면 maxFileSize 가 선택된다", () => {
  const bodyLimit = 80 * MiB; // 83,886,080 B
  const maxFileSize = 50 * MiB; // 52,428,800 B — body/1.34(≈62.6MiB)보다 작음
  assert.equal(computeEffectiveFileLimitBytes(maxFileSize, bodyLimit), maxFileSize);
});

test("maxFileSize 가 body 기준보다 크면 body 기준(÷1.34)이 선택된다", () => {
  const bodyLimit = 80 * MiB;
  const maxFileSize = 200 * MiB; // body/1.34(≈62.6MiB)보다 큼
  const expected = bodyLimit / 1.34;
  assert.equal(computeEffectiveFileLimitBytes(maxFileSize, bodyLimit), expected);
});

test("maxFileSize = 0(무제한)이면 body 기준(÷1.34)이 선택된다", () => {
  const bodyLimit = 80 * MiB;
  assert.equal(computeEffectiveFileLimitBytes(0, bodyLimit), bodyLimit / 1.34);
});

test("maxFileSize 가 음수이면 body 기준(÷1.34)이 선택된다", () => {
  const bodyLimit = 80 * MiB;
  assert.equal(computeEffectiveFileLimitBytes(-1, bodyLimit), bodyLimit / 1.34);
});

test("회귀 방지: bodyLimit 80MB + maxFileSize 200MB 조합은 내림 59MiB — 반올림하면 60 이 되어 실패해야 하는 경계 케이스", () => {
  const bodyLimit = 80 * MiB;
  const maxFileSize = 200 * MiB;
  const result = computeEffectiveFileLimitBytes(maxFileSize, bodyLimit);
  assert.equal(Math.floor(result / MiB), 59);
});
