/**
 * 테스트 전용 preload — `@qdrant/js-client-rest` 의 QdrantClient 호출 3종을 네트워크 없이 고정 응답으로 바꾼다.
 *
 * 용도: child process 로 띄운 데몬·자동 백업 worker 가 실제 Qdrant 없이 기동 단계(ensureCollection·getCollectionInfo)를
 * 지나가게 해, 그 뒤의 안전백업 디렉터리 준비(N2)·SQLCipher 단계 격리(RF12)를 검증한다.
 * 이 파일은 `node --import <이 파일 URL>` 로만 로드되며 운영 코드·dist 에는 들어가지 않는다.
 *
 * 스텁하지 않은 호출(스냅샷 생성 등 fetch 경로)은 그대로 QDRANT_URL 로 나가므로 테스트는 닫힌 로컬 포트나
 * 테스트가 직접 띄운 가짜 HTTP 서버를 QDRANT_URL 로 준다.
 */
import { QdrantClient } from "@qdrant/js-client-rest";

/** config.qdrant.collectionName 과 같은 규칙 (COLLECTION_NAME, 기본 memories) */
const collectionName = process.env.COLLECTION_NAME ?? "memories";

/** 컬렉션이 이미 있다고 답한다 — ensureCollection 이 생성 분기로 가지 않는다 */
QdrantClient.prototype.getCollections = async function getCollectionsStub() {
  return { collections: [{ name: collectionName }] };
};

/** 빈 컬렉션 정보 — 벡터 차원이 없으므로 ensureCollection 은 차원 비교 없이 "이미 존재함" 분기로 간다 */
QdrantClient.prototype.getCollection = async function getCollectionStub() {
  return { status: "green", points_count: 0, segments_count: 0, config: { params: { vectors: {} } } };
};

/** 기존 컬렉션의 store 인덱스 보강 호출 — 성공으로 답한다 */
QdrantClient.prototype.createPayloadIndex = async function createPayloadIndexStub() {
  return { operation_id: 0, status: "completed" };
};
