import test, { after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";

import { firstContainingRoot, isPathInside, rejectSymlink } from "../src/utils/pathGuard.js";

test("path guard allows root itself and children", () => {
  const root = path.join(tmpdir(), "zime-path-root");
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, path.join(root, "child", "file.txt")), true);
});

test("path guard rejects parent traversal and sibling prefix bypass", () => {
  const root = path.join(tmpdir(), "zime-path-root");
  assert.equal(isPathInside(root, path.join(root, "..", "outside.txt")), false);
  assert.equal(isPathInside(root, `${root}-evil/file.txt`), false);
});

test("firstContainingRoot returns the matching resolved root", () => {
  const root = path.join(tmpdir(), "zime-path-root");
  assert.equal(firstContainingRoot([root], path.join(root, "ok.txt")), path.resolve(root));
  assert.equal(firstContainingRoot([root], `${root}-evil/nope.txt`), null);
});

/* ── P2-3: symlink 우회 차단 — 실제 symlink 픽스처 기반 ──
 * base/
 *   root/                     ← 허용 루트
 *     inner/real.txt          ← 루트 내부 일반 파일
 *     link-internal           → root/inner/real.txt (루트 내부 → 내부 link)
 *     link-to-secret          → outside/secret.txt  (루트 내부 → 외부 file link)
 *     link-dir                → outside/            (루트 내부 → 외부 dir link)
 *   outside/secret.txt        ← 루트 외부 파일
 */
const base = mkdtempSync(path.join(tmpdir(), "zime-path-guard-"));
const fixtureRoot = path.join(base, "root");
const outside = path.join(base, "outside");
const secretFile = path.join(outside, "secret.txt");
const realFile = path.join(fixtureRoot, "inner", "real.txt");
const linkToSecret = path.join(fixtureRoot, "link-to-secret");
const linkDir = path.join(fixtureRoot, "link-dir");
const linkInternal = path.join(fixtureRoot, "link-internal");

mkdirSync(path.join(fixtureRoot, "inner"), { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(secretFile, "secret");
writeFileSync(realFile, "real");
symlinkSync(secretFile, linkToSecret);
symlinkSync(outside, linkDir);
symlinkSync(realFile, linkInternal);

after(() => {
  rmSync(base, { recursive: true, force: true });
});

test("path guard rejects symlink inside root pointing to outside file", () => {
  /* 문자열상으로는 루트 내부지만 실경로는 외부 → 거부되어야 한다 */
  assert.equal(isPathInside(fixtureRoot, linkToSecret), false);
  assert.equal(firstContainingRoot([fixtureRoot], linkToSecret), null);
});

test("path guard rejects path traversing a symlinked directory to outside", () => {
  /* root/link-dir/secret.txt — 중간 디렉토리 symlink 경유 외부 접근도 거부 */
  assert.equal(isPathInside(fixtureRoot, path.join(linkDir, "secret.txt")), false);
});

test("path guard still allows in-root symlink resolving inside root", () => {
  /* 루트 내부 → 내부 link는 실경로도 내부이므로 허용 (realpath 정규화의 양성 케이스) */
  assert.equal(isPathInside(fixtureRoot, linkInternal), true);
  assert.equal(isPathInside(fixtureRoot, realFile), true);
});

test("path guard allows non-existent child via nearest-ancestor realpath walk", () => {
  /* 미존재 경로는 존재하는 조상까지 realpath 후 잔여 구간 결합으로 판정 */
  assert.equal(isPathInside(fixtureRoot, path.join(fixtureRoot, "not-yet", "new.txt")), true);
  assert.equal(isPathInside(fixtureRoot, path.join(outside, "not-yet.txt")), false);
});

test("rejectSymlink throws on symlink, passes regular and non-existent paths", () => {
  assert.throws(() => rejectSymlink(linkToSecret, "filePath"), /symbolic link/);
  assert.throws(() => rejectSymlink(linkInternal, "filePath"), /symbolic link/);
  assert.doesNotThrow(() => rejectSymlink(realFile, "filePath"));
  assert.doesNotThrow(() => rejectSymlink(path.join(fixtureRoot, "ghost.txt"), "filePath"));
});
