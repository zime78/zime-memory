import test from "node:test";
import assert from "node:assert/strict";

import {
  OpenAIProvider,
  type OpenAIProviderOptions,
} from "../src/services/providers/openaiProvider.js";

const baseOptions: OpenAIProviderOptions = {
  baseUrl: "http://127.0.0.1:11234/v1/",
  apiKey: "test-only-key",
  model: "mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ",
  dimensions: 2,
  sendDimensions: false,
  queryPrefix: "query: ",
  documentPrefix: "",
  timeoutMs: 1_000,
  maxRetries: 2,
  retryBaseDelayMs: 1,
};

test("OpenAI provider sends MLX-compatible query input without dimensions", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let requestedUrl = "";
  let requestedInit: RequestInit | undefined;
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    requestedInit = init;
    return new Response(
      JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const provider = new OpenAIProvider(baseOptions);
  const vector = await provider.generateEmbedding("memory", "query");
  const body = JSON.parse(String(requestedInit?.body)) as Record<string, unknown>;

  assert.equal(requestedUrl, "http://127.0.0.1:11234/v1/embeddings");
  assert.deepEqual(body.input, ["query: memory"]);
  assert.equal(body.model, baseOptions.model);
  assert.equal("dimensions" in body, false);
  assert.equal(
    (requestedInit?.headers as Record<string, string>).Authorization,
    "Bearer test-only-key",
  );
  assert.deepEqual(vector, [3, 4]);
});

test("OpenAI provider validates model availability and vector dimensions", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const provider = new OpenAIProvider(baseOptions);
  globalThis.fetch = async (input) => {
    if (String(input).endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: baseOptions.model }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ data: [{ index: 0, embedding: [1] }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  assert.equal(await provider.isAvailable(), true);
  await assert.rejects(
    provider.generateEmbedding("bad", "document"),
    /임베딩 차원 불일치/,
  );
});

test("OpenAI provider retries transient MLX connection failures", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls < 3) {
      const error = new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect timeout"), {
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      });
      throw error;
    }
    return new Response(
      JSON.stringify({ data: [{ index: 0, embedding: [3, 4] }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const provider = new OpenAIProvider(baseOptions);
  assert.deepEqual(await provider.generateEmbedding("retry", "document"), [3, 4]);
  assert.equal(calls, 3);
});

test("OpenAI provider does not retry non-transient 4xx responses", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("invalid input", { status: 400 });
  };

  const provider = new OpenAIProvider(baseOptions);
  await assert.rejects(
    provider.generateEmbedding("bad", "document"),
    /HTTP 400/,
  );
  assert.equal(calls, 1);
});
