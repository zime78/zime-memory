/**
 * 임베딩 서비스 (Strategy Pattern)
 * EMBEDDING_PROVIDER 환경변수에 따라 적절한 프로바이더를 선택하여 임베딩을 생성한다.
 * - "openai" (기본값): OpenAI 호환 API (m3r-serve / MLX Core 포함)
 * - "local": @huggingface/transformers 로컬 임베딩
 * - "off": 임베딩 비활성 (제로 벡터)
 */

import { createHash, randomUUID } from "node:crypto";
import { config } from "../config.js";
import { info } from "../utils/logger.js";

export const EMBEDDING_SCHEMA_VERSION = 2;
export const EMBEDDING_NORMALIZATION_VERSION = "l2-v1" as const;

export type EmbeddingStatus = "pending" | "synced" | "skipped" | "failed";
export type EmbeddingInputType = "query" | "document";

export interface EmbeddingDescriptor {
  embed_provider: string;
  embed_model: string;
  embed_dim: number;
  embed_schema_version: number;
  embed_document_prefix_hash: string;
  embed_query_prefix_hash: string;
  embed_normalization: typeof EMBEDDING_NORMALIZATION_VERSION;
}

export interface EmbeddingMetadata extends EmbeddingDescriptor {
  embed_status: EmbeddingStatus;
  embed_revision: string;
  embed_at?: string;
}

/** 임베딩 프로바이더 공통 인터페이스 */
export interface EmbeddingProvider {
  /** 프로바이더 이름 */
  readonly name: string;
  /** 임베딩 벡터 차원 수 */
  readonly dimensions: number;
  /** 텍스트를 벡터 임베딩으로 변환한다 */
  generateEmbedding(text: string, inputType: EmbeddingInputType): Promise<number[]>;
  /** 프로바이더 사용 가능 여부를 확인한다 */
  isAvailable(): Promise<boolean>;
}

/** 현재 활성 프로바이더 싱글톤 */
let provider: EmbeddingProvider | null = null;

/**
 * 설정에 따라 적절한 임베딩 프로바이더를 생성한다.
 * 모듈을 동적 import하여 불필요한 의존성 로딩을 방지한다.
 */
async function createProvider(): Promise<EmbeddingProvider> {
  const providerType = config.embedding.provider;

  switch (providerType) {
    case "openai": {
      const { OpenAIProvider } = await import("./providers/openaiProvider.js");
      return new OpenAIProvider();
    }
    case "local": {
      const { LocalProvider } = await import("./providers/localProvider.js");
      return new LocalProvider();
    }
    case "off": {
      const { NoopProvider } = await import("./providers/noopProvider.js");
      return new NoopProvider();
    }
    default:
      throw new Error(`알 수 없는 임베딩 프로바이더: ${providerType}`);
  }
}

/**
 * 현재 활성 프로바이더 인스턴스를 반환한다.
 * 최초 호출 시 프로바이더를 생성하고 캐싱한다.
 */
export async function getProvider(): Promise<EmbeddingProvider> {
  if (!provider) {
    provider = await createProvider();
    info(`임베딩 프로바이더 초기화: ${provider.name} (${provider.dimensions}차원)`);
  }
  return provider;
}

/**
 * 임베딩/해시 계산 시 AI 풍부화 섹션을 제외한다.
 * cycle 방지 + 검색 품질 보존.
 *
 * `<!-- enrichment-start -->` ~ `<!-- enrichment-end -->` 사이의 모든 텍스트
 * (마커 자체 포함) 를 제거한다. 다중 occurrence 안전, 마커 없으면 idempotent.
 *
 * @param text - 원본 텍스트
 * @returns enrichment 마커 블록이 제거된 텍스트
 */
export function stripEnrichmentMarkers(text: string): string {
  return text.replace(/<!-- enrichment-start -->.*?<!-- enrichment-end -->/gs, "");
}

/**
 * 주어진 텍스트를 벡터 임베딩으로 변환한다.
 * 기존 호출부와의 호환성을 유지하는 래퍼 함수.
 *
 * 입력 텍스트에서 AI 풍부화 마커 블록을 제거한 뒤 임베딩을 생성한다.
 * (검색 결과 오염 + 양방향 백링크 cycle 방지)
 *
 * @param text - 임베딩할 텍스트
 * @returns 벡터 배열
 */
export async function generateEmbedding(
  text: string,
  inputType: EmbeddingInputType = "document",
): Promise<number[]> {
  text = stripEnrichmentMarkers(text);
  const p = await getProvider();
  const vector = await p.generateEmbedding(text, inputType);
  if (vector.length !== p.dimensions) {
    throw new Error(
      `임베딩 차원 불일치: provider=${p.name}, expected=${p.dimensions}, actual=${vector.length}`,
    );
  }
  return normalizeEmbedding(vector);
}

/** NaN/Infinity를 거부하고 L2 정규화한다. 영벡터는 그대로 반환한다. */
export function normalizeEmbedding(vector: number[]): number[] {
  if (vector.length === 0 || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("임베딩 벡터가 비어 있거나 유한하지 않은 값을 포함합니다");
  }
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (magnitude < 1e-10) return [...vector];
  return vector.map((value) => value / magnitude);
}

/** 현재 설정 기준 임베딩 모델명을 반환한다. */
export function getEmbeddingModelName(): string {
  if (config.embedding.provider === "local") {
    return config.embedding.localModel;
  }
  if (config.embedding.provider === "off") {
    return "off";
  }
  return config.embedding.model;
}

/** 실제 프로바이더가 적용하는 prefix를 반환한다. */
function getEmbeddingPrefix(inputType: EmbeddingInputType): string {
  if (config.embedding.provider !== "openai") return "";
  return inputType === "query"
    ? config.embedding.queryPrefix
    : config.embedding.documentPrefix;
}

export function hashEmbeddingPrefix(prefix: string): string {
  return createHash("sha256").update(prefix, "utf8").digest("hex");
}

/** 현재 저장 벡터와 검색 query가 공유해야 하는 versioned 변환 계약. */
export function getEmbeddingDescriptor(): EmbeddingDescriptor {
  return {
    embed_provider: config.embedding.provider,
    embed_model: getEmbeddingModelName(),
    embed_dim: getEmbeddingDimensions(),
    embed_schema_version: EMBEDDING_SCHEMA_VERSION,
    embed_document_prefix_hash: hashEmbeddingPrefix(getEmbeddingPrefix("document")),
    embed_query_prefix_hash: hashEmbeddingPrefix(getEmbeddingPrefix("query")),
    embed_normalization: EMBEDDING_NORMALIZATION_VERSION,
  };
}

/** query/document 전처리가 달라 저장 벡터를 검색에 재사용할 수 없는지 확인한다. */
export function requiresSeparateQueryEmbedding(): boolean {
  return getEmbeddingPrefix("query") !== getEmbeddingPrefix("document");
}

/**
 * Qdrant payload에 기록할 임베딩 메타데이터를 만든다.
 * `pending`은 placeholder/stale vector 상태이므로 `embed_at`을 새로 쓰지 않는다.
 */
export function buildEmbeddingMetadata(
  status: EmbeddingStatus = "synced",
  at: string = new Date().toISOString(),
): EmbeddingMetadata {
  const metadata: EmbeddingMetadata = {
    ...getEmbeddingDescriptor(),
    embed_status: status,
    embed_revision: randomUUID(),
  };
  if (status === "synced") {
    metadata.embed_at = at;
  }
  return metadata;
}

/**
 * 현재 프로바이더가 임베딩 비활성(off) 모드인지 확인한다.
 */
export function isEmbeddingOff(): boolean {
  return config.embedding.provider === "off";
}

/**
 * 현재 프로바이더의 벡터 차원 수를 반환한다.
 * 프로바이더가 아직 초기화되지 않았으면 config 기반으로 추정한다.
 */
export function getEmbeddingDimensions(): number {
  if (provider) return provider.dimensions;
  // 프로바이더 초기화 전에도 차원을 알 수 있도록 config 기반 추정
  if (config.embedding.provider === "local") {
    // local 모델의 기본 차원 (all-MiniLM-L6-v2 = 384)
    return 384;
  }
  return config.embedding.dimensions;
}
