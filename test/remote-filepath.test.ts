import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";

test("remote CLI rejects filePath before making an API request", async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.equal(typeof address, "object");
  const port = address && typeof address === "object" ? address.port : 0;

  try {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx/esm",
          path.resolve("src/cli/main.ts"),
          "--remote",
          "save",
          "--store",
          "files",
          "--file-path",
          "/tmp/zime-memory-test.txt",
          "--mime-type",
          "text/plain",
          "--description",
          "test file",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            ZIME_API_URL: `http://127.0.0.1:${port}`,
            ZIME_API_KEY: "test-key",
          },
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("close", (code) => resolve({ code, stderr }));
    });

    /* D5: filePath 거부는 입력 오류 — 종료 코드 계약(0/1/2/3)의 InputError(2) 여야 한다 */
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /remote\/API mode에서는 filePath/);
    assert.equal(requests, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
