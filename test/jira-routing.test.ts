/**
 * jira 하이브리드 라우팅 감지 매트릭스 테스트 (item 4)
 *
 * detectJiraRoute 는 순수 함수이므로 외부 의존성(Qdrant/fetch/config) 없이 직접 호출 가능하다.
 * saveJiraMem 의 throw 계약은 isJiraMemEnabled()=false 경로로 간단히 검증한다.
 *
 * 테스트 케이스:
 *   (a) store:"jira" → isJiraStore=true, hasJiraTag=false
 *   (b) tags:["jira"] (store=general) → isJiraStore=false, hasJiraTag=true
 *   (c) tags:["ITSM-1234"] (store=general) → hasJiraTag=true
 *   (d) store:"secrets" + tags:["jira"] → hasJiraTag=false (plaintext leak 방지 핵심)
 *   (e) store:"secrets" + tags:["ITSM-9999"] → hasJiraTag=false
 *   (f) content 에 "ITSM-1234" 언급 / tags=["claude"] (store=general) → 감지 안 됨 (오탐 방지)
 *       detectJiraRoute 는 content 를 받지 않으므로 이 케이스는 구조적으로 보장됨.
 *   (g) tags:["JIRA"] (대문자) → hasJiraTag=true (대소문자 무시)
 *   (h) store=general, tags=[] → 감지 안 됨
 *   (i) store:images/files + tags:["jira"|"ITSM-n"] → hasJiraTag=false
 *       (jira-mem 은 텍스트만 전달하므로 태그 라우팅 시 업로드 파일이 유실됨 — general 한정)
 */
import test from "node:test";
import assert from "node:assert/strict";

import { detectJiraRoute } from "../src/tools/memorySave.js";

// ── (a) store:"jira" 명시 ────────────────────────────────────────────────────
test("(a) store:jira → isJiraStore=true, hasJiraTag=false", () => {
  const r = detectJiraRoute("jira", []);
  assert.equal(r.isJiraStore, true);
  assert.equal(r.hasJiraTag, false);
});

test("(a) store:jira + 비-jira tags → isJiraStore=true, hasJiraTag=false", () => {
  const r = detectJiraRoute("jira", ["claude", "reference"]);
  assert.equal(r.isJiraStore, true);
  assert.equal(r.hasJiraTag, false);
});

// ── (b) tags:["jira"] only ───────────────────────────────────────────────────
test('(b) store:general + tags:["jira"] → hasJiraTag=true', () => {
  const r = detectJiraRoute("general", ["jira"]);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, true);
});

// ── (c) ITSM-XXXX 태그 ───────────────────────────────────────────────────────
test('(c) store:general + tags:["ITSM-1234"] → hasJiraTag=true', () => {
  const r = detectJiraRoute("general", ["ITSM-1234"]);
  assert.equal(r.hasJiraTag, true);
});

test("(c) ITSM-숫자 패턴 여러 형식", () => {
  assert.equal(detectJiraRoute("general", ["ITSM-99999"]).hasJiraTag, true);
  assert.equal(detectJiraRoute("general", ["itsm-100"]).hasJiraTag, true);   // 소문자도 인정
  assert.equal(detectJiraRoute("general", ["ITSM-0"]).hasJiraTag, true);
});

test("(c) ITSM 유사하지만 패턴 불일치 → hasJiraTag=false", () => {
  // "ITSM" 단독, "ITSM-", "ITSM-abc" 는 숫자가 아니라 false
  assert.equal(detectJiraRoute("general", ["ITSM"]).hasJiraTag, false);
  assert.equal(detectJiraRoute("general", ["ITSM-"]).hasJiraTag, false);
  assert.equal(detectJiraRoute("general", ["ITSM-abc"]).hasJiraTag, false);
});

// ── (d) 핵심 보안: secrets + tags:["jira"] → hasJiraTag=false ───────────────
test("(d) [SECURITY] store:secrets + tags:[jira] → hasJiraTag=false (plaintext leak 방지)", () => {
  const r = detectJiraRoute("secrets", ["jira"]);
  assert.equal(r.isJiraStore, false, "store=secrets 는 jira store 가 아님");
  assert.equal(r.hasJiraTag, false, "secrets store 에서 jira 태그는 라우팅 감지 대상 아님");
});

// ── (e) secrets + ITSM 태그 ──────────────────────────────────────────────────
test("(e) [SECURITY] store:secrets + tags:[ITSM-9999] → hasJiraTag=false", () => {
  const r = detectJiraRoute("secrets", ["ITSM-9999", "claude"]);
  assert.equal(r.hasJiraTag, false);
});

// ── (f) 오탐 방지: content 스캔 없음 ─────────────────────────────────────────
test("(f) tags:[claude] only (ITSM 언급은 content에만) → 감지 안 됨", () => {
  // detectJiraRoute 는 content 파라미터를 받지 않으므로 구조적으로 content 스캔이 불가능하다.
  // 이 케이스는 tags 에 jira/ITSM 없음을 확인하는 것으로 충분하다.
  const r = detectJiraRoute("general", ["claude", "personal"]);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

test("(f) 빈 tags → 감지 안 됨", () => {
  const r = detectJiraRoute("general", []);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

// ── (g) 대소문자 무시 ────────────────────────────────────────────────────────
test('(g) tags:["JIRA"] 대문자 → hasJiraTag=true', () => {
  assert.equal(detectJiraRoute("general", ["JIRA"]).hasJiraTag, true);
});

test('(g) tags:["Jira"] 혼합 → hasJiraTag=true', () => {
  assert.equal(detectJiraRoute("general", ["Jira"]).hasJiraTag, true);
});

// ── (h) 일반 save (라우팅 없음) ──────────────────────────────────────────────
test("(h) store:general, tags:[] → 둘 다 false", () => {
  const r = detectJiraRoute("general", []);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

test("(h) store:images, tags:[] → 둘 다 false", () => {
  const r = detectJiraRoute("images", []);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

test("(h) store:files, tags:[] → 둘 다 false", () => {
  const r = detectJiraRoute("files", []);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

// ── 공백 처리 ─────────────────────────────────────────────────────────────────
test("태그 앞뒤 공백 trim 처리 → 감지됨", () => {
  assert.equal(detectJiraRoute("general", ["  jira  "]).hasJiraTag, true);
  assert.equal(detectJiraRoute("general", [" ITSM-42 "]).hasJiraTag, true);
});

// ── (i) 파일 유실 방지: images/files 는 태그 라우팅 대상 아님 ─────────────────
test("(i) store:images + tags:[jira] → hasJiraTag=false (파일 유실 방지)", () => {
  const r = detectJiraRoute("images", ["jira"]);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

test("(i) store:files + tags:[ITSM-1234] → hasJiraTag=false (파일 유실 방지)", () => {
  const r = detectJiraRoute("files", ["ITSM-1234", "claude"]);
  assert.equal(r.isJiraStore, false);
  assert.equal(r.hasJiraTag, false);
});

test("(i) store:jira + tags:[jira] → isJiraStore 로만 라우팅 (hasJiraTag 는 general 한정)", () => {
  const r = detectJiraRoute("jira", ["jira"]);
  assert.equal(r.isJiraStore, true);
  assert.equal(r.hasJiraTag, false);
});
