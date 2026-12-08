/**
 * 도구별 동작 규칙 + 카테고리 가이드 섹션
 * 사용자가 특정 도구의 기본 동작·필수 검증을 알아야 할 때 LLM이 참조하는 핵심 규칙들이다.
 */

/** 메모리 카테고리 enum 가이드 */
export const CATEGORIES_SECTION: string = `## 카테고리
| 카테고리 | 용도 | 예시 |
|----------|------|------|
| note | 일반 메모 | 회의 내용, 아이디어 |
| knowledge | 학습/지식 | 기술 정보, 개념 정리 |
| reference | 참조 정보 | URL, 문서 위치, 설정값 |
| snippet | 코드 조각 | 자주 쓰는 명령어, 코드 패턴 |
| decision | 의사결정 | 기술 선택 이유, 아키텍처 결정 |
| custom | 기타 | 분류 불가 항목 |`;

/** 도구별 핵심 동작 규칙 (save/get/update/bulk_delete/search/list/import) */
export const BEHAVIORS_SECTION: string = `## 주요 동작 규칙
- save: 유사도 0.9 이상 기존 메모리 존재 시 duplicateWarning 포함 (저장은 진행), 관련 메모리 추천
- get: 관련 메모리(유사도 0.5 이상)를 최대 3건 추천
- update: content/title 변경 시 임베딩 재생성, createdAt 유지, status를 published로 변경 시 expiresAt 제거
- bulk_delete: 최소 1개 필터 필수 (전체 삭제 방지)
- search: scoreThreshold 기본 0.3, limit 기본 5, 기본적으로 published만 검색 (includeDrafts로 변경 가능)
- list: 기본적으로 published만 조회 (includeDrafts로 변경 가능), 날짜 범위 필터(fromDate/toDate) 지원
- import: skipDuplicates 기본 true, id 지정 시 원본 ID 보존`;
