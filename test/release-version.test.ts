/**
 * OD6 — CLI 패키지 버전·lock·CHANGELOG 일관성
 *
 * `--version`·API `/version` 은 package.json 의 version 을 그대로 보여 준다(src/cli/main.ts·src/api/routes/health.ts).
 * 운영 runbook 이 새 빌드를 `--help` grep 대신 버전으로 구분하려면, 버전을 올릴 때 lock 과 CHANGELOG 도 같은 값이어야
 * 한다. 이 테스트는 그 세 곳이 어긋나지 않는지만 본다(어느 버전인지는 고정하지 않는다).
 *
 * 검증:
 *   - package-lock.json 의 루트 version 과 packages[""].version 이 package.json version 과 같다
 *   - CHANGELOG.md 에 그 버전으로 시작하는 `## ` 절이 정확히 1개 있고, 그 절에 `### 동작 변경` 목록이 있다
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * CLI 루트의 JSON 파일을 읽는다.
 *
 * @param name - package.json·package-lock.json
 */
function readJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8")) as Record<string, unknown>;
}

test("OD6: package-lock.json 의 루트 버전이 package.json 버전과 같다", () => {
  const version = readJson("package.json").version;
  assert.equal(typeof version, "string");
  const lock = readJson("package-lock.json") as { version?: string; packages?: Record<string, { version?: string }> };
  assert.equal(lock.version, version, "package-lock.json version");
  assert.equal(lock.packages?.[""]?.version, version, 'package-lock.json packages[""].version');
});

test("OD6: CHANGELOG 에 현재 버전 절이 1개 있고 그 절에 `### 동작 변경` 목록이 있다", () => {
  const version = readJson("package.json").version as string;
  const lines = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("\n");
  const starts = lines.flatMap((line, index) => (line === `## ${version}` || line.startsWith(`## ${version} `) ? [index] : []));
  assert.equal(starts.length, 1, `CHANGELOG 에 '## ${version}' 절이 정확히 1개 있어야 한다`);
  const rest = lines.slice(starts[0] + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  const section = end === -1 ? rest : rest.slice(0, end);
  assert.ok(section.includes("### 동작 변경"), `'## ${version}' 절에 '### 동작 변경' 목록이 있어야 한다`);
});
