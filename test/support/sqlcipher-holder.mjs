// G7·RF5 테스트용 연결 보유 프로세스 — 부모의 IPC 메시지로만 동작한다(타이머·sleep 없음).
// rw: 운영 initSqlcipher 와 같이 read-write + WAL 로 열고 유지(daemon·API 상태), ro: D5 백업처럼 읽기 전용 연결 유지.
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3-multiple-ciphers";

let db = null;

process.on("message", (m) => {
  try {
    if (m.op === "open") {
      db = new Database(m.dbPath, m.mode === "ro" ? { readonly: true, fileMustExist: true, timeout: 0 } : { timeout: 0 });
      db.pragma(`key = "x'${m.key}'"`);
      if (m.mode !== "ro") db.pragma("journal_mode = WAL");
      process.send({ ok: true, rows: db.prepare("SELECT COUNT(*) AS n FROM secrets").get().n });
    } else if (m.op === "write") {
      const insert = db.prepare(
        "INSERT INTO secrets (id, name, value, secret_type) VALUES (?, ?, 'v', 'password')",
      );
      for (let i = 0; i < m.count; i += 1) insert.run(randomUUID(), `${m.prefix}-${i}`);
      process.send({ ok: true, rows: db.prepare("SELECT COUNT(*) AS n FROM secrets").get().n });
    } else if (m.op === "exclusive") {
      // 다른 복원 세션처럼 배타 잠금을 잡고 유지한다 (beginSqlcipherRestore 와 같은 pragma 순서)
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE; COMMIT;");
      process.send({ ok: true });
    } else if (m.op === "count") {
      process.send({
        ok: true,
        rows: db.prepare("SELECT COUNT(*) AS n FROM secrets").get().n,
        integrity: db.pragma("integrity_check", { simple: true }),
      });
    } else if (m.op === "close") {
      db?.close();
      db = null;
      process.send({ ok: true });
    }
  } catch (err) {
    process.send({ ok: false, code: err?.code, error: String(err?.message ?? err) });
  }
});
process.on("disconnect", () => process.exit(0));
