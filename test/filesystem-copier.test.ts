import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  writeFile,
  readFile,
  readdir,
  stat,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  copyBufferWithProcess,
  copyFileWithProcess,
  fileSizeWithProcess,
  listFilesWithProcess,
  pathExistsWithProcess,
  removeFileWithProcess,
  waitForWritableDirectoryWithProcess,
} from "../src/services/filesystemCopier.js";


test("OS child process 파일 복사는 원자적 교체와 0600 권한을 보장한다", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zime-fs-copy-"));
  try {
    const sourcePath = path.join(dir, "source.db");
    const destinationPath = path.join(dir, "backup.db");
    const payload = Buffer.alloc(256 * 1024, 0x2a);
    await writeFile(sourcePath, payload);

    const result = await copyFileWithProcess({
      sourcePath,
      destinationPath,
      timeoutMs: 2_000,
      mode: 0o600,
    });

    assert.equal(result.bytes, payload.length);
    assert.deepEqual(await readFile(destinationPath), payload);
    assert.equal((await stat(destinationPath)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("OS child process 파일 복사 실패는 기존 파일을 보존하고 partial을 정리한다", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zime-fs-copy-failure-"));
  try {
    const sourcePath = path.join(dir, "missing.db");
    const destinationPath = path.join(dir, "backup.db");
    await writeFile(destinationPath, "previous-backup", { mode: 0o600 });

    await assert.rejects(
      copyFileWithProcess({
        sourcePath,
        destinationPath,
        timeoutMs: 2_000,
        mode: 0o600,
      }),
      /backup file copy failed/,
    );

    assert.equal(await readFile(destinationPath, "utf-8"), "previous-backup");
    assert.deepEqual(
      (await readdir(dir)).filter(
        (entry) => entry.includes(".partial-") || entry.includes(".zime-write-probe-"),
      ),
      [],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Buffer 복사는 staging 파일을 거쳐 최종 파일과 0600 권한을 만든다", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zime-buffer-copy-"));
  try {
    const destinationPath = path.join(dir, "object.bin");
    const payload = Buffer.from("buffer-backup");

    const result = await copyBufferWithProcess(payload, {
      destinationPath,
      timeoutMs: 2_000,
      mode: 0o600,
    });

    assert.equal(result.bytes, payload.length);
    assert.deepEqual(await readFile(destinationPath), payload);
    assert.equal((await stat(destinationPath)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("외장 볼륨용 메타데이터 작업도 timeout 가능한 child process로 격리한다", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zime-fs-metadata-"));
  try {
    const nestedDir = path.join(dir, "nested");
    const firstFile = path.join(nestedDir, "first.db");
    const secondFile = path.join(nestedDir, "second.db");
    const ignoredDir = path.join(nestedDir, "child");

    await waitForWritableDirectoryWithProcess(nestedDir, 2_000);
    await writeFile(firstFile, "first");
    await writeFile(secondFile, "second");
    await mkdir(ignoredDir);

    assert.equal(await pathExistsWithProcess(firstFile, 2_000), true);
    assert.equal(await pathExistsWithProcess(path.join(dir, "missing"), 2_000), false);
    assert.equal(await fileSizeWithProcess(firstFile, 2_000), 5);
    assert.deepEqual(
      (await listFilesWithProcess(nestedDir, 2_000)).sort(),
      [firstFile, secondFile].sort(),
    );

    await removeFileWithProcess(firstFile, 2_000);
    assert.equal(await pathExistsWithProcess(firstFile, 2_000), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("expectedBytes 가 다르면 rename 전에 실패해 목적지를 만들거나 덮어쓰지 않고 partial 을 남기지 않는다 (RF13)", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "zime-fs-copy-size-"));
  try {
    const sourcePath = path.join(dir, "snapshot.db");
    const destinationPath = path.join(dir, "out", "secrets_rf13.db");
    const payload = Buffer.alloc(64 * 1024, 0x5a);
    await writeFile(sourcePath, payload);
    const leftovers = async (): Promise<string[]> =>
      (await readdir(path.dirname(destinationPath))).filter(
        (entry) => entry.includes(".partial-") || entry.includes(".zime-write-probe-"),
      );

    // 목적지가 없을 때: 잘린 사본(크기 불일치)이 정상 이름으로 생기면 안 된다
    await assert.rejects(
      copyFileWithProcess({ sourcePath, destinationPath, timeoutMs: 2_000, mode: 0o600, expectedBytes: payload.length + 1 }),
      /backup file size mismatch/,
    );
    await assert.rejects(stat(destinationPath), { code: "ENOENT" });
    assert.deepEqual(await leftovers(), []);

    // 목적지가 있을 때: 기존 파일을 불일치 사본으로 덮어쓰면 안 된다
    await writeFile(destinationPath, "previous-good-backup", { mode: 0o600 });
    await assert.rejects(
      copyFileWithProcess({ sourcePath, destinationPath, timeoutMs: 2_000, mode: 0o600, expectedBytes: payload.length - 1 }),
      /backup file size mismatch/,
    );
    assert.equal(await readFile(destinationPath, "utf-8"), "previous-good-backup");
    assert.deepEqual(await leftovers(), []);

    // 크기가 맞으면 기존처럼 원자적으로 교체한다
    const result = await copyFileWithProcess({
      sourcePath,
      destinationPath,
      timeoutMs: 2_000,
      mode: 0o600,
      expectedBytes: payload.length,
    });
    assert.equal(result.bytes, payload.length);
    assert.deepEqual(await readFile(destinationPath), payload);
    assert.equal((await stat(destinationPath)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
