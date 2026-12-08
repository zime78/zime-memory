/**
 * 테스트 전용 preload — scripts/sqlcipher-snapshot.mjs --restore 의 파일시스템 호출 순서(fsync·rename·link·chmod)를 기록하고,
 * 필요하면 link(2) 를 지원하지 않는 파일시스템을 흉내 낸다 (G7 라운드 1 보완: 교체 전후 fsync, DR 의 rename 대체).
 *   ZM_TEST_FS_TRACE=<파일>         호출 기록(JSON 한 줄씩)을 프로세스 종료 때 쓴다
 *   ZM_TEST_LINK_UNSUPPORTED=<경로> 이 경로를 목적지로 하는 link 를 EPERM 으로 실패시킨다
 *   ZM_TEST_CHMOD_FAIL_MATCH=<문자열> 경로에 이 문자열이 들어간 chmod 를 EPERM 으로 실패시킨다 (RB-L1 — 보존본 권한 조정 실패)
 * 도우미는 `node:fs` 의 이름 있는 export 를 쓰므로 fs 객체를 바꾼 뒤 syncBuiltinESMExports() 로 반영한다.
 * `node --import <이 파일 URL>` 로만 로드되며 운영 코드·dist 에는 들어가지 않는다.
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const traceFile = process.env.ZM_TEST_FS_TRACE;
const linkUnsupportedTo = process.env.ZM_TEST_LINK_UNSUPPORTED;
const chmodFailMatch = process.env.ZM_TEST_CHMOD_FAIL_MATCH;
const events = [];
const fdPaths = new Map();
const orig = {
  openSync: fs.openSync,
  fsyncSync: fs.fsyncSync,
  renameSync: fs.renameSync,
  linkSync: fs.linkSync,
  chmodSync: fs.chmodSync,
  writeFileSync: fs.writeFileSync,
};

/** 원래 openSync 를 부르고 fd → 경로를 기억한다 */
fs.openSync = function openSyncTraced(p, ...rest) {
  const fd = orig.openSync.call(this, p, ...rest);
  fdPaths.set(fd, path.resolve(String(p)));
  return fd;
};
/** fsync 대상 경로를 기록한다 */
fs.fsyncSync = function fsyncSyncTraced(fd) {
  events.push({ op: "fsync", path: fdPaths.get(fd) });
  return orig.fsyncSync.call(this, fd);
};
/** rename 을 기록한다 */
fs.renameSync = function renameSyncTraced(from, to) {
  events.push({ op: "rename", from: path.resolve(String(from)), to: path.resolve(String(to)) });
  return orig.renameSync.call(this, from, to);
};
/** link 를 기록하고, 지정 목적지면 link 미지원 FS 처럼 EPERM 으로 실패한다 */
fs.linkSync = function linkSyncTraced(from, to) {
  events.push({ op: "link", from: path.resolve(String(from)), to: path.resolve(String(to)) });
  if (linkUnsupportedTo && path.resolve(String(to)) === path.resolve(linkUnsupportedTo)) {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
  }
  return orig.linkSync.call(this, from, to);
};
/** chmod 를 기록하고, 경로에 지정 문자열이 들어 있으면 권한 없음(EPERM)으로 실패한다 */
fs.chmodSync = function chmodSyncTraced(p, mode) {
  events.push({ op: "chmod", path: path.resolve(String(p)), mode });
  if (chmodFailMatch && String(p).includes(chmodFailMatch)) {
    throw Object.assign(new Error("EPERM: operation not permitted, chmod"), { code: "EPERM" });
  }
  return orig.chmodSync.call(this, p, mode);
};
syncBuiltinESMExports();

if (traceFile) {
  process.on("exit", () => {
    orig.writeFileSync(traceFile, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  });
}
