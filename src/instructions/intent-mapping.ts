/**
 * 자연어 의도 매핑 섹션
 * data/natural-language-map.json (SSOT)을 import하여 INTENT_SECTION 문자열을 합성한다.
 * 매핑 변경은 반드시 JSON 파일에서 수행하고 npm run build를 실행해야 한다.
 */

import map from "./data/natural-language-map.json" with { type: "json" };

/** 단일 자연어 매핑 항목 (JSON SSOT 스키마) */
interface NLMapping {
  /** 매핑되는 자연어 표현 목록 */
  phrases: string[];
  /** 라우팅될 MCP 도구 이름 */
  tool: string;
  /** 도구 호출 시 추가될 파라미터 (선택) */
  params?: Record<string, unknown>;
  /** 사람용 주석 (선택) */
  _note?: string;
}

/** JSON SSOT 루트 스키마 */
interface NLMapFile {
  mappings: NLMapping[];
}

const data = map as unknown as NLMapFile;

/**
 * params 객체를 instructions 출력 형식 문자열로 직렬화한다
 * 예: { status: "draft" } → "status: \"draft\""
 */
function formatParams(params: Record<string, unknown>): string {
  return Object.entries(params)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");
}

/**
 * 단일 매핑 항목을 markdown bullet 한 줄로 변환한다
 * 형식: - "구문1", "구문2" → tool_name (param1: value, ...)
 */
function formatMapping(m: NLMapping): string {
  const phrases = m.phrases.map((p) => `"${p}"`).join(", ");
  let line = `- ${phrases} → ${m.tool}`;
  if (m.params) {
    line += ` (${formatParams(m.params)})`;
  } else if (m._note) {
    line += ` (${m._note})`;
  }
  return line;
}

/** MCP 서버 instructions의 자연어 의도 매핑 섹션 (JSON SSOT 기반 자동 합성) */
export const INTENT_SECTION: string = `## 자연어 의도 매핑\n${data.mappings
  .map(formatMapping)
  .join("\n")}`;
