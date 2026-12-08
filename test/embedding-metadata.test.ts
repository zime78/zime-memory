import test from "node:test";
import assert from "node:assert/strict";

import {
  EMBEDDING_NORMALIZATION_VERSION,
  EMBEDDING_SCHEMA_VERSION,
  buildEmbeddingMetadata,
  getEmbeddingModelName,
  hashEmbeddingPrefix,
  normalizeEmbedding,
} from "../src/services/embeddingService.js";
import { buildEmbeddingSearchFilter } from "../src/services/qdrantService.js";

test("embedding metadata records provider, model, dimension, schema, and synced timestamp", () => {
  const metadata = buildEmbeddingMetadata("synced", "2026-05-17T00:00:00.000Z");

  assert.equal(metadata.embed_provider, "openai");
  assert.equal(metadata.embed_model, getEmbeddingModelName());
  assert.equal(metadata.embed_dim, 1024);
  assert.equal(metadata.embed_schema_version, EMBEDDING_SCHEMA_VERSION);
  assert.equal(metadata.embed_document_prefix_hash, hashEmbeddingPrefix(""));
  assert.equal(metadata.embed_query_prefix_hash, hashEmbeddingPrefix(""));
  assert.equal(metadata.embed_normalization, EMBEDDING_NORMALIZATION_VERSION);
  assert.equal(metadata.embed_status, "synced");
  assert.equal(metadata.embed_at, "2026-05-17T00:00:00.000Z");
});

test("pending embedding metadata does not claim a fresh embed_at", () => {
  const metadata = buildEmbeddingMetadata("pending", "2026-05-17T00:00:00.000Z");

  assert.equal(metadata.embed_status, "pending");
  assert.equal(metadata.embed_at, undefined);
});

test("embedding search filter excludes stale or incompatible vectors", () => {
  const filter = buildEmbeddingSearchFilter({ store: "general" }) as {
    must: Array<{ key: string; match: { value: unknown } }>;
  };
  const byKey = new Map(filter.must.map((condition) => [condition.key, condition.match.value]));

  assert.equal(byKey.get("store"), "general");
  assert.equal(byKey.get("embed_provider"), "openai");
  assert.equal(byKey.get("embed_model"), getEmbeddingModelName());
  assert.equal(byKey.get("embed_schema_version"), EMBEDDING_SCHEMA_VERSION);
  assert.equal(byKey.get("embed_status"), "synced");
  assert.equal(byKey.get("embed_document_prefix_hash"), hashEmbeddingPrefix(""));
  assert.equal(byKey.get("embed_normalization"), EMBEDDING_NORMALIZATION_VERSION);
  assert.equal(byKey.has("embed_query_prefix_hash"), false);
});

test("embedding vectors are L2-normalized and invalid values fail closed", () => {
  assert.deepEqual(normalizeEmbedding([3, 4]), [0.6, 0.8]);
  assert.deepEqual(normalizeEmbedding([0, 0]), [0, 0]);
  assert.throws(() => normalizeEmbedding([1, Number.NaN]), /유한하지 않은/);
});
