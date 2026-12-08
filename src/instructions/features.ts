/**
 * 기능별 가이드 섹션 (Draft/Pin/Tag/Link/Backup/Reindex/Embedding)
 * 사용자가 특정 기능을 활용할 때 알아야 할 옵션·환경변수·동작 규칙을 LLM에게 전달한다.
 */

/** Draft 모드와 TTL 옵션 안내 */
const DRAFT_TTL = `## 임시 저장 (Draft) & TTL
- status: "published"(기본) 또는 "draft"(임시 저장)
- ttl: draft 메모리에 자동 만료 기간 설정 (예: "3d", "12h")
- draft + ttl 설정 시 expiresAt이 자동 계산됨
- published로 변경 시 expiresAt과 ttl이 자동 제거됨`;

/** 우선순위 enum */
const PRIORITY = `## 우선순위
low, medium(기본), high, critical`;

/** 메모리 고정 옵션 */
const PIN = `## 메모리 고정 (Pin)
- pinned: true로 저장하면 검색/목록에서 상단에 표시
- memory_update로 pinned 토글 가능`;

/** 태깅 정책 (Claude 직접 제공) */
const TAGGING = `## 태깅
- 태그는 Claude가 memory_save 호출 시 내용을 분석하여 직접 tags 파라미터로 제공한다
- 로컬 LLM 의존 없이 고품질 태깅이 가능하다`;

/** 메모리 연결 (parentId/relatedIds/link) */
const LINK = `## 메모리 연결 (Link)
- parentId: 상위 메모리 지정 (계층 구조)
- relatedIds: 연결 메모리 목록 (네트워크 구조)
- memory_link: 두 메모리 간 양방향/단방향 관계 설정`;

/** 카테고리 요약 (LLM 종합) */
const SUMMARIZE = `## 카테고리 요약
- memory_summarize: 카테고리/태그별 메모리를 LLM으로 종합 요약 (LLM_MODEL 환경변수 설정 필요, 선택사항)`;

/** 백업 (로컬·원격 SSH 2중화) */
const BACKUP = `## 백업
- memory_backup: Qdrant 스냅샷 생성, 선택적 NAS 복사
- listOnly: true로 스냅샷 목록만 조회
- memory_backup(remoteBackup: true): SSH로 원격 호스트에 시크릿 백업 (2중화)
- memory_backup(remoteStatus: true): 원격 백업 상태 조회
- memory_backup(remoteList: true): 원격 스냅샷 목록 조회`;

/** 재인덱싱 (모델·프로바이더 변경) */
const REINDEX = `## 재인덱싱
- memory_reindex: 임베딩 모델 또는 프로바이더 변경 시 전체 벡터 재생성
- confirm: "CONFIRM" 입력 필수 (실수 방지)
- 프로바이더 전환 시 차원 불일치를 감지하면 기존 컬렉션을 보존하고 별도 마이그레이션을 요구
- EMBEDDING_PROVIDER=off 상태에서는 재인덱싱 불가`;

/** 임베딩 프로바이더 모드 (openai/local/off) */
const EMBEDDING = `## 임베딩 프로바이더
- EMBEDDING_PROVIDER=openai (기본): m3r-serve·MLX Core 등 OpenAI 호환 /v1/embeddings API 사용
- EMBEDDING_PROVIDER=local: @huggingface/transformers 로컬 임베딩 (외부 서버 불필요, 384차원)
- EMBEDDING_PROVIDER=off: 임베딩 비활성, 키워드/필터 검색만 가능 (의미 유사도 검색 불가)
- 프로바이더 전환 후 반드시 memory_reindex 실행 필요`;

/** 기능별 가이드 통합 섹션 (개행으로 구분된 9개 서브섹션) */
export const FEATURES_SECTION: string = [
  DRAFT_TTL,
  PRIORITY,
  PIN,
  TAGGING,
  LINK,
  SUMMARIZE,
  BACKUP,
  REINDEX,
  EMBEDDING,
].join("\n\n");
