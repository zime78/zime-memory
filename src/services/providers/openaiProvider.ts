/**
 * OpenAI 호환 임베딩 프로바이더.
 * MLX Core의 `/v1/embeddings`를 포함한 OpenAI 형식 서버를 지원한다.
 */

import { config } from "../../config.js";
import { error as logError, warn } from "../../utils/logger.js";
import type { EmbeddingInputType, EmbeddingProvider } from "../embeddingService.js";

interface OpenAIEmbeddingResponse {
  data?: Array<{
    index: number;
    embedding: number[];
  }>;
}

interface OpenAIModelsResponse {
  data?: Array<{ id: string }>;
}

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  dimensions: number;
  sendDimensions: boolean;
  queryPrefix: string;
  documentPrefix: string;
  timeoutMs: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function defaultOptions(): OpenAIProviderOptions {
  return {
    baseUrl: config.embedding.openai.baseUrl,
    apiKey: config.embedding.openai.apiKey,
    model: config.embedding.model,
    dimensions: config.embedding.dimensions,
    sendDimensions: config.embedding.openai.sendDimensions,
    queryPrefix: config.embedding.queryPrefix,
    documentPrefix: config.embedding.documentPrefix,
    timeoutMs: config.embedding.openai.timeoutMs,
    maxRetries: DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
  };
}

function retryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  if (err instanceof TypeError) return true;
  const cause = (err as Error & { cause?: { code?: string } }).cause;
  return Boolean(cause?.code && RETRYABLE_NETWORK_CODES.has(cause.code));
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class OpenAIProvider implements EmbeddingProvider {
  readonly name = "openai";
  readonly dimensions: number;
  private readonly options: OpenAIProviderOptions;

  constructor(options: OpenAIProviderOptions = defaultOptions()) {
    if (!options.baseUrl.trim()) throw new Error("EMBEDDING_BASE_URL이 비어 있습니다");
    if (!options.model.trim()) throw new Error("EMBEDDING_MODEL이 비어 있습니다");
    if (!Number.isInteger(options.dimensions) || options.dimensions <= 0) {
      throw new Error("EMBEDDING_DIMENSIONS는 양의 정수여야 합니다");
    }
    if (
      options.maxRetries !== undefined &&
      (!Number.isInteger(options.maxRetries) || options.maxRetries < 0)
    ) {
      throw new Error("maxRetries는 0 이상의 정수여야 합니다");
    }
    if (
      options.retryBaseDelayMs !== undefined &&
      (!Number.isFinite(options.retryBaseDelayMs) || options.retryBaseDelayMs < 0)
    ) {
      throw new Error("retryBaseDelayMs는 0 이상의 숫자여야 합니다");
    }
    this.options = {
      ...options,
      baseUrl: options.baseUrl.replace(/\/+$/, ""),
    };
    this.dimensions = options.dimensions;
  }

  private headers(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      ...(this.options.apiKey
        ? { Authorization: `Bearer ${this.options.apiKey}` }
        : {}),
    };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const maxRetries = this.options.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryBaseDelayMs =
      this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;

    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs);
      try {
        const response = await fetch(url, { ...init, signal: controller.signal });
        const retryableStatus = response.status === 429 || response.status >= 500;
        if (!retryableStatus || attempt >= maxRetries) return response;
        await response.body?.cancel().catch(() => undefined);
        warn(
          `OpenAI 호환 요청 재시도: status=${response.status}, attempt=${attempt + 1}/${maxRetries}`,
        );
      } catch (err) {
        if (!retryableNetworkError(err) || attempt >= maxRetries) throw err;
        warn(
          `OpenAI 호환 요청 재시도: network-error, attempt=${attempt + 1}/${maxRetries}`,
        );
      } finally {
        clearTimeout(timeout);
      }
      await delay(retryBaseDelayMs * 2 ** attempt);
    }
  }

  async generateEmbedding(
    text: string,
    inputType: EmbeddingInputType,
  ): Promise<number[]> {
    const prefix =
      inputType === "query"
        ? this.options.queryPrefix
        : this.options.documentPrefix;
    const body: Record<string, unknown> = {
      model: this.options.model,
      input: [prefix + text],
    };
    if (this.options.sendDimensions) {
      body.dimensions = this.options.dimensions;
    }

    try {
      const response = await this.request(`${this.options.baseUrl}/embeddings`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const responseBody = await response.text();
        throw new Error(
          `OpenAI 호환 임베딩 요청 실패 (HTTP ${response.status}): ${responseBody.slice(0, 500)}`,
        );
      }

      const data = (await response.json()) as OpenAIEmbeddingResponse;
      const embedding = data.data?.find((item) => item.index === 0)?.embedding;
      if (!embedding) {
        throw new Error("OpenAI 호환 응답에 index=0 임베딩이 없습니다");
      }
      if (embedding.length !== this.options.dimensions) {
        throw new Error(
          `임베딩 차원 불일치: expected=${this.options.dimensions}, actual=${embedding.length}`,
        );
      }
      if (embedding.some((value) => !Number.isFinite(value))) {
        throw new Error("임베딩 응답에 유한하지 않은 값이 포함되어 있습니다");
      }
      return embedding;
    } catch (err) {
      logError("OpenAI 호환 임베딩 생성 실패:", err);
      throw err;
    }
  }

  /** `/v1/models`에서 설정 모델이 정확히 노출되는지 확인한다. */
  async isAvailable(): Promise<boolean> {
    try {
      const response = await this.request(`${this.options.baseUrl}/models`, {
        method: "GET",
        headers: this.headers(),
      });
      if (!response.ok) return false;
      const data = (await response.json()) as OpenAIModelsResponse;
      return data.data?.some((model) => model.id === this.options.model) ?? false;
    } catch {
      return false;
    }
  }
}
