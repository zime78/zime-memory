import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalObjectStorage } from "../src/services/localObjectStorage.js";

test("filesystem attachments stay separated and survive a new storage instance", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zime-memory-objects-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new LocalObjectStorage(root);
  await store.initialize(["images", "files"]);
  const image = Buffer.from([0, 1, 2, 255]);
  const file = Buffer.from("file contents");

  const added = await store.put("images", "example.bin", image, "image/png");
  await store.put("files", "example.bin", file, "application/octet-stream");
  await assert.rejects(() => store.put("images", "example.bin", file, "text/plain"));

  const reopened = new LocalObjectStorage(root);
  await reopened.initialize(["images", "files"]);
  assert.deepEqual(await reopened.read("images", "example.bin"), image);
  assert.deepEqual(await reopened.read("files", "example.bin"), file);
  const [listed] = await reopened.list("images", "example");
  assert.equal(listed.etag, added.etag);
  assert.equal(listed.size, image.length);
  assert.equal((await reopened.stat("images", "example.bin")).mimeType, "image/png");

  await reopened.remove("images", "example.bin");
  await reopened.remove("images", "example.bin");
  assert.deepEqual(await reopened.list("images"), []);
  assert.deepEqual(await reopened.read("files", "example.bin"), file);
});

test("object storage rejects keys and bucket names that are paths", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zime-memory-objects-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const store = new LocalObjectStorage(root);
  await store.initialize(["files"]);
  for (const badKey of ["../note", "/note", "..", "folder\\note", "note\0"]) {
    assert.throws(() => store.read("files", badKey), /저장 경로/);
  }
  await assert.rejects(store.initialize(["../other"]), /저장 경로/);
  assert.deepEqual(await store.list("files"), []);
});
