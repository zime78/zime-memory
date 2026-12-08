import test from "node:test";
import assert from "node:assert/strict";

import { assertStoreMatches, payloadStore } from "../src/utils/storeGuard.js";

test("payloadStore defaults missing store to general", () => {
  assert.equal(payloadStore({ title: "legacy" }), "general");
});

test("assertStoreMatches accepts matching stores", () => {
  assert.doesNotThrow(() => assertStoreMatches({ store: "images" }, "images"));
  assert.doesNotThrow(() => assertStoreMatches({ title: "legacy" }, "general"));
});

test("assertStoreMatches rejects mismatches with requested and actual store", () => {
  assert.throws(
    () => assertStoreMatches({ store: "general" }, "files"),
    /requested=files, actual=general/,
  );
});
