/**
 * 테스트 전용 preload — SQLCipher 백업 검증 단계의 `PRAGMA integrity_check` 실패를 흉내 낸다 (RF12·RF17).
 *
 * `VACUUM INTO` 스냅샷은 원본을 다시 쓰는 방식이라 구조상 항상 일관돼, 원본을 조작해서는 검증 실패 분기를
 * 실행할 수 없다. 그래서 파일 이름에 ZM_TEST_FAIL_INTEGRITY_MATCH 문자열이 들어간 연결에서만
 * integrity_check 결과를 손상 보고로 바꾼다 — 라이브 DB 연결과 다른 PRAGMA 는 그대로 둔다.
 * `node --import <이 파일 URL>` 로만 로드되며 운영 코드·dist 에는 들어가지 않는다.
 *
 * 복원 사후 검증(F2) 주입 — 도우미 --restore 의 사후 검증만 실패시키려고 쓴다:
 *   ZM_TEST_FAIL_AFTER_SWAP=1   대상을 이름이 정확히 같은 연결로 좁히고, 그 파일 옆에 `<이름>.pre-restore-*`(교체 때 옛 main
 *                               보존본)가 생긴 뒤에만 주입한다 — 교체 전 현재 DB 검사는 그대로 통과한다
 *   ZM_TEST_COUNT_DELTA_MATCH   이 이름의 연결에서 `SELECT COUNT(*) AS cnt FROM secrets` 결과에 1 을 더한다(행 수 불일치 주입)
 */
import { readdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";

const match = process.env.ZM_TEST_FAIL_INTEGRITY_MATCH;
const countMatch = process.env.ZM_TEST_COUNT_DELTA_MATCH;
const afterSwapOnly = process.env.ZM_TEST_FAIL_AFTER_SWAP === "1";
if (!match && !countMatch) {
  throw new Error("fail-sqlcipher-integrity fixture: ZM_TEST_FAIL_INTEGRITY_MATCH 또는 ZM_TEST_COUNT_DELTA_MATCH 가 필요합니다");
}

/**
 * 주입 대상 연결인지 본다.
 *
 * @param {import("better-sqlite3-multiple-ciphers").Database} conn - 연결
 * @param {string} target - 대상 파일 경로(또는 부분 문자열)
 * @returns {boolean} 주입 대상이면 true
 */
function targeted(conn, target) {
  const name = String(conn.name);
  if (!afterSwapOnly) return name.includes(target);
  if (name !== target) return false;
  const base = path.basename(target);
  return readdirSync(path.dirname(target)).some((file) => file.startsWith(`${base}.pre-restore-`));
}

const originalPragma = Database.prototype.pragma;

/**
 * integrity_check 만 가로채는 pragma 래퍼.
 *
 * @param {string} source - PRAGMA 본문
 * @param {object} [options] - better-sqlite3 pragma 옵션 (simple 등)
 * @returns {unknown} 대상 연결의 integrity_check 면 손상 보고 문자열, 그 외에는 원래 결과
 */
Database.prototype.pragma = function pragmaWithInjectedCorruption(source, options) {
  if (match && /^\s*integrity_check\b/i.test(String(source)) && targeted(this, match)) {
    return "*** in database main *** Page 2: simulated corruption (test fixture)";
  }
  return originalPragma.call(this, source, options);
};

if (countMatch) {
  const originalPrepare = Database.prototype.prepare;

  /**
   * secrets 행 수 조회만 가로채 결과에 1 을 더하는 prepare 래퍼 (사후 검증의 행 수 대조 주입).
   *
   * @param {string} sql - SQL 문
   * @returns {object} 대상이면 get() 결과의 cnt 를 1 늘린 문장, 그 외에는 원래 문장
   */
  Database.prototype.prepare = function prepareWithCountDelta(sql) {
    const statement = originalPrepare.call(this, sql);
    if (/^\s*SELECT COUNT\(\*\) AS cnt FROM secrets\s*$/i.test(String(sql)) && targeted(this, countMatch)) {
      return {
        get: (...args) => {
          const row = statement.get(...args);
          return { ...row, cnt: row.cnt + 1 };
        },
      };
    }
    return statement;
  };
}
