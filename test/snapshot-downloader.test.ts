import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { downloadFileWithCurl } from "../src/services/snapshotDownloader.js";

let server: Server | undefined;
let workDir: string | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  if (workDir) {
    await rm(workDir, { recursive: true, force: true });
    workDir = undefined;
  }
});

test("curl snapshot 다운로드는 partial 파일을 원자적으로 최종 파일로 전환한다", async () => {
  const payload = Buffer.alloc(128 * 1024, 0x5a);
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-length": payload.length });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  workDir = await mkdtemp(path.join(tmpdir(), "zime-snapshot-curl-"));
  const destinationPath = path.join(workDir, "snapshot.bin");

  const result = await downloadFileWithCurl({
    url: `http://127.0.0.1:${address.port}/snapshot`,
    destinationPath,
    timeoutMs: 2_000,
    curlPath: "/usr/bin/curl",
  });

  assert.equal(result.bytes, payload.length);
  assert.deepEqual(await readFile(destinationPath), payload);
  assert.deepEqual(await readdir(workDir), ["snapshot.bin"]);
});

test("curl snapshot 다운로드는 hard timeout 시 child를 종료하고 partial을 제거한다", async () => {
  server = createServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200);
      res.end("late-response");
    }, 500);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  workDir = await mkdtemp(path.join(tmpdir(), "zime-snapshot-timeout-"));
  const destinationPath = path.join(workDir, "snapshot.bin");
  const startedAt = Date.now();

  await assert.rejects(
    downloadFileWithCurl({
      url: `http://127.0.0.1:${address.port}/slow`,
      destinationPath,
      timeoutMs: 50,
      curlPath: "/usr/bin/curl",
    }),
    /snapshot download hard timeout 50ms/,
  );

  assert.ok(Date.now() - startedAt < 400, "curl child timeout이 지연 응답보다 먼저 반환해야 함");
  assert.deepEqual(await readdir(workDir), []);
});
