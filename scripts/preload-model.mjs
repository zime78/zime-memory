// API와 워커가 같은 모델 캐시를 쓰므로 워커가 먼저 캐시를 채운다.
if (process.env.EMBEDDING_PROVIDER === "local") {
  const { generateEmbedding } = await import("../dist/services/embeddingService.js");
  await generateEmbedding("zime-memory", "query");
}
