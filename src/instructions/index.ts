/**
 * MCP 서버 instructions 조립 진입점
 * Server({ instructions: INSTRUCTIONS })에 전달되어 매 세션 자동 주입된다.
 * 변경 영향 범위가 크므로 모듈 분리는 intent-mapping/behaviors/features 3개로 보수적으로 유지한다.
 */

import { INTENT_SECTION } from "./intent-mapping.js";
import { CATEGORIES_SECTION, BEHAVIORS_SECTION } from "./behaviors.js";
import { FEATURES_SECTION } from "./features.js";

/** 시스템 소개 (서버 정체성·기능 요약) */
const HEADER: string =
  "Qdrant 벡터 DB 기반 개인 메모리 시스템. 3-Mode 임베딩(openai/local/off)으로 텍스트를 벡터화하여 저장하고, 의미 기반 유사도 검색을 수행한다.";

/** MCP 서버 사용 지침 — 자연어 의도 매핑, 카테고리, 동작 규칙, 기능별 가이드를 결합한다 */
export const INSTRUCTIONS: string = [
  HEADER,
  INTENT_SECTION,
  CATEGORIES_SECTION,
  BEHAVIORS_SECTION,
  FEATURES_SECTION,
].join("\n\n");
