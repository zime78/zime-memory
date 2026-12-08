import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

test("공개 Docker 이미지가 Node 26 빌드에 사용한 실행 파일을 그대로 쓴다", () => {
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /^FROM node:26-trixie AS build$/m);
  assert.match(dockerfile, /^COPY --from=build \/usr\/local\/bin\/node \/usr\/local\/bin\/node$/m);

  const pkg = require("../package.json") as { engines?: { node?: string } };
  assert.doesNotMatch(pkg.engines?.node ?? "", /(?:^|\|\|\s*)20\.x/);
});

test("최신 Node 26 런타임에서 SQLCipher native 모듈이 공식 지원되고 로드된다", (t) => {
  // engines 는 Node 22/23/24/26 을 모두 허용하므로 Node 26 단언은 기본 skip 한다.
  // Node 26 환경에서 `ZIME_ASSERT_NODE26=1 npm test` 로 실행한다.
  if (process.env.ZIME_ASSERT_NODE26 !== "1") {
    t.skip(
      `Node 26 런타임 단언은 ZIME_ASSERT_NODE26=1 일 때만 실행합니다 (현재 ${process.version} — engines 허용 범위)`,
    );
    return;
  }
  const runtimeMajor = Number(process.versions.node.split(".")[0]);
  assert.equal(runtimeMajor, 26, `빌드 런타임은 Node 26이어야 함: ${process.version}`);

  const pkg = require("better-sqlite3-multiple-ciphers/package.json") as {
    version: string;
    engines?: { node?: string };
  };
  assert.match(
    pkg.engines?.node ?? "",
    /26\.x/,
    `better-sqlite3-multiple-ciphers ${pkg.version}가 Node 26을 공식 지원해야 함`,
  );

  const Database = require("better-sqlite3-multiple-ciphers") as new (
    filename: string,
  ) => {
    prepare(sql: string): { get(): { value: number } };
    close(): void;
  };
  const db = new Database(":memory:");
  try {
    assert.equal(db.prepare("select 1 as value").get().value, 1);
  } finally {
    db.close();
  }
});
