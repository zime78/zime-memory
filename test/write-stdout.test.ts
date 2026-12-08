/**
 * writeStdout / writeStderr 쓰기 오류 처리 단위 테스트 (가짜 Writable 주입)
 *
 * 검증 범위:
 *  - 정상 쓰기는 내용을 그대로 전달하고 resolve 한다.
 *  - EPIPE(읽는 쪽 조기 종료)만 허용 — resolve 해 호출자가 의도한 종료 코드를 유지하게 한다.
 *  - 그 외 쓰기 오류(ENOSPC·EIO)는 StdoutWriteError(한국어 메시지 + 원인 code)로 reject 한다
 *    — 디스크가 가득 찬 `export > file` 이 exit 0 으로 끝나던 결함의 회귀 방지.
 *  - 쓰기 실패 뒤 스트림이 내보내는 'error' 이벤트가 처리되지 않은 예외로 새지 않는다.
 *  - 성공한 쓰기는 'error' 리스너를 남기지 않는다 — 반복 호출해도 리스너가 쌓이지 않는다.
 *  - writeStderr 는 쓰기 완료까지 기다리되 EPIPE 를 포함한 모든 쓰기 오류를 무시한다(reject 하지 않음)
 *    — stderr 오류가 호출자가 의도한 종료 코드를 바꾸지 않게 한다.
 *
 * 종료 코드(exit 1)·stderr 안내까지의 E2E 는 cli-remote-output / cli-queue-json 테스트가 맡는다.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";

import { writeStdout, writeStderr, StdoutWriteError } from "../src/cli/io.js";

/**
 * 모든 write 를 지정한 code 의 오류로 실패시키는 가짜 Writable 을 만든다.
 * 실제 스트림처럼 write 콜백에 오류를 넘기고, 이어서 'error' 이벤트를 내보낸다(autoDestroy).
 *
 * @param code - 실패 오류 코드 (예: "EPIPE", "ENOSPC")
 */
function failingWritable(code: string): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback(
        Object.assign(new Error(`${code}: simulated write failure`), { code, syscall: "write" }),
      );
    },
  });
}

/** 스트림이 write 콜백 뒤 nextTick 으로 내보내는 'error' 이벤트까지 흘려보낸다 */
function flushErrorEvents(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("writeStdout: 정상 쓰기는 내용을 그대로 전달하고 resolve 한다", async () => {
  const chunks: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
  await writeStdout("한글 출력\n", sink);
  assert.equal(chunks.join(""), "한글 출력\n");
});

test("writeStdout: EPIPE 는 허용해 resolve 하고, 뒤따르는 'error' 이벤트도 흡수한다", async () => {
  const stream = failingWritable("EPIPE");
  await writeStdout("x\n", stream);
  // 리스너가 없었다면 여기서 처리되지 않은 'error' 로 테스트 프로세스가 실패한다
  await flushErrorEvents();
  assert.equal((stream.errored as NodeJS.ErrnoException | null)?.code, "EPIPE");
});

test("writeStdout: ENOSPC·EIO 는 StdoutWriteError(한국어 메시지 + 원인 code)로 reject 한다", async () => {
  for (const code of ["ENOSPC", "EIO"]) {
    const stream = failingWritable(code);
    await assert.rejects(writeStdout("x\n", stream), (err: unknown) => {
      assert.ok(err instanceof StdoutWriteError, `${code}: StdoutWriteError 여야 한다`);
      assert.equal(err.code, code);
      assert.match(err.message, new RegExp(`^stdout 쓰기 실패\\(${code}\\)`));
      assert.match(err.message, /출력이 끝까지 기록되지 않았을 수 있습니다/);
      assert.equal((err.cause as NodeJS.ErrnoException).code, code);
      return true;
    });
    await flushErrorEvents();
    assert.equal((stream.errored as NodeJS.ErrnoException | null)?.code, code);
  }
});

test("writeStdout: code 없는 쓰기 오류도 EPIPE 가 아니므로 reject 한다", async () => {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error("unknown write failure"));
    },
  });
  await assert.rejects(writeStdout("x\n", stream), (err: unknown) => {
    assert.ok(err instanceof StdoutWriteError);
    assert.equal(err.code, undefined);
    assert.match(err.message, /^stdout 쓰기 실패 — .*unknown write failure/);
    return true;
  });
  await flushErrorEvents();
});

/**
 * 모든 write 를 성공시키며 받은 내용을 모으는 가짜 Writable 을 만든다.
 *
 * @param chunks - 받은 청크를 UTF-8 문자열로 쌓을 배열
 */
function collectingWritable(chunks: string[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString("utf8"));
      callback();
    },
  });
}

test("writeStdout: 성공한 쓰기는 'error' 리스너를 남기지 않는다 — 반복 호출해도 누적되지 않음", async () => {
  const chunks: string[] = [];
  const sink = collectingWritable(chunks);
  const baseline = sink.listenerCount("error");
  // 기본 maxListeners(10)를 넘겨 호출 — 리스너가 남으면 개수가 늘고 MaxListenersExceededWarning 이 난다
  for (let i = 0; i < 15; i++) {
    await writeStdout(`${i}\n`, sink);
    assert.equal(sink.listenerCount("error"), baseline, `${i + 1}번째 호출 뒤 리스너가 남으면 안 된다`);
  }
  assert.equal(chunks.length, 15);
});

test("writeStdout: 실패한 쓰기의 'error' 리스너는 뒤따르는 'error' 이벤트를 흡수한 뒤 떨어진다", async () => {
  const stream = failingWritable("EPIPE");
  const baseline = stream.listenerCount("error");
  await writeStdout("x\n", stream);
  await flushErrorEvents();
  assert.equal(stream.listenerCount("error"), baseline);
});

test("writeStderr: 정상 쓰기는 내용을 그대로 전달하고, 성공 뒤 'error' 리스너를 남기지 않는다", async () => {
  const chunks: string[] = [];
  const sink = collectingWritable(chunks);
  const baseline = sink.listenerCount("error");
  for (let i = 0; i < 15; i++) {
    await writeStderr(`[memory_search] 사유 ${i}\n`, sink);
  }
  assert.equal(sink.listenerCount("error"), baseline);
  assert.equal(chunks[0], "[memory_search] 사유 0\n");
  assert.equal(chunks.length, 15);
});

test("writeStderr: EPIPE·ENOSPC·EIO·code 없는 오류 모두 reject 하지 않고 resolve 한다 ('error' 이벤트도 흡수)", async () => {
  for (const code of ["EPIPE", "ENOSPC", "EIO"]) {
    const stream = failingWritable(code);
    // reject 되면 여기서 테스트가 실패한다 — stderr 오류는 종료 코드를 바꾸지 않아야 한다
    await writeStderr("x\n", stream);
    // 리스너가 없었다면 여기서 처리되지 않은 'error' 로 테스트 프로세스가 실패한다
    await flushErrorEvents();
    assert.equal((stream.errored as NodeJS.ErrnoException | null)?.code, code);
    assert.equal(stream.listenerCount("error"), 0);
  }
  const noCode = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error("unknown write failure"));
    },
  });
  await writeStderr("x\n", noCode);
  await flushErrorEvents();
});
