/**
 * memory_search `includeJira:false` 원격 호출의 CLI 쪽 방어.
 *
 * 구버전 API(0.2.10 이하)의 memory_search 스키마는 모르는 키를 조용히 버린다(zod 기본 strip).
 * 그래서 includeJira:false 를 보내도 HTTP 200 으로 jira-mem 결과를 섞어 돌려줄 수 있다.
 * includeJira:false 면 CLI 가 출력 직전에 store:"jira" 결과를 한 번 더 제거한다.
 * 서버가 jira-mem 을 섞는 검색은 general(store 생략 포함)과 all 뿐이라 방어도 그 둘에만 적용한다 —
 * images·files·secrets 응답(compact 포함)은 서버 것을 그대로 쓴다.
 * compact 응답은 결과마다 store 가 없어 가려낼 수 없으므로, 호출 측은 compact:true 일 때만 전체 형태로 받아 여기서 줄인다.
 * 지운 건수는 호출 측(adapter.ts)이 stderr 경고 1줄로 알린다 — 결과가 --limit 보다 적어질 수 있기 때문이다(RF14).
 */

/** 이 방어를 적용하는 원격 도구 */
const GUARDED_TOOL = "memory_search";

/**
 * jira-mem 결과가 섞일 수 있는 memory_search store 값 — 생략(서버 기본 general)·general·all.
 * images·files·secrets 검색은 구버전 API(01fe8226 memorySearch.ts:269, storeRouter.ts:207)에서도 jira-mem 을 부르지 않는다.
 */
const JIRA_MERGING_STORES: ReadonlySet<unknown> = new Set([undefined, "general", "all"]);

/**
 * 원격 호출 인자가 jira 제외 방어 대상인지 판정한다.
 *
 * @param toolName - 도구 이름 (예: memory_search)
 * @param args - 병합된 원격 호출 인자
 * @returns memory_search 이고 includeJira 가 정확히 false 이며 store 가 jira 를 섞는 검색(생략·general·all)이면 true
 */
export function jiraGuardActive(toolName: string, args: Record<string, unknown>): boolean {
  return toolName === GUARDED_TOOL && args.includeJira === false && JIRA_MERGING_STORES.has(args.store);
}

/**
 * includeJira 가 지정됐는데 boolean 이 아닌지 판정한다.
 * 원격 모드는 CLI 가 zod 검증을 하지 않고, 구버전 API 는 이 키를 버리므로 API 버전과 무관하게 여기서 막는다.
 *
 * @param toolName - 도구 이름
 * @param args - 병합된 원격 호출 인자
 * @returns memory_search 에 boolean 이 아닌 includeJira 가 있으면 true
 */
export function hasInvalidIncludeJira(toolName: string, args: Record<string, unknown>): boolean {
  return (
    toolName === GUARDED_TOOL &&
    Object.prototype.hasOwnProperty.call(args, "includeJira") &&
    typeof args.includeJira !== "boolean"
  );
}

/**
 * 검색 결과 1건이 jira-mem 에서 온 것인지 판정한다(최상위 store 또는 payload.store 기준).
 *
 * @param item - 결과 항목
 */
function isJiraResult(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as { store?: unknown; payload?: { store?: unknown } | null };
  return record.store === "jira" || record.payload?.store === "jira";
}

/**
 * 전체 형태 검색 결과 1건을 서버 compact 형태 {id, title, score} 로 줄인다. 제목은 결과 모양별 서버 formatter 규칙을 따른다.
 *  - general·images·files 항목(title 있음, memorySearch.ts:315-353): 서버가 정한 title 그대로
 *  - all 항목(payload 있음, memorySearch.ts:98-108): payload.title, 없으면 "(제목 없음)" — all 에 섞인 secrets 항목도 서버와 같다
 *  - secrets 행(name 있음, memorySearch.ts:142-150): name
 * 서버 formatter(`memorySearch.ts:98-108·142-150·315-353`)의 compact 제목·score 규칙을 복제했으므로, 그 formatter 를 바꾸면
 * 이 함수도 함께 고친다(테스트 기대값도 같은 규칙을 흉내 내므로 한쪽만 바뀌면 잡히지 않는다 — 공유 함수화는 후속).
 *
 * @param item - 전체 형태 결과 항목
 */
function toCompactResult(item: unknown): { id: unknown; title: unknown; score: number | null } {
  const record = (item ?? {}) as { id?: unknown; title?: unknown; name?: unknown; score?: unknown; payload?: { title?: unknown } | null };
  const has = (key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const title = has("title")
    ? record.title
    : has("payload")
      ? record.payload?.title || "(제목 없음)"
      : has("name")
        ? record.name
        : "(제목 없음)";
  return { id: record.id, title, score: typeof record.score === "number" ? record.score : null };
}

/**
 * memory_search 원격 응답 envelope 에서 jira 결과를 지운 새 envelope 를 돌려준다.
 * 에러 envelope·JSON 이 아닌 본문·results 배열이 없는 페이로드는 손대지 않는다(종료 코드 판정 불변).
 *
 * @param raw - API 가 돌려준 원본 응답(MCP envelope)
 * @param compact - true 면 결과를 서버 compact 형태 {resultCount, results:[{id,title,score}]} 로 줄인다
 * @param onDropped - jira 결과를 1건 이상 지웠을 때 지운 건수로 한 번 부른다(호출자 stderr 경고용, RF14)
 * @returns jira 결과가 빠진 envelope (대상이 아니거나 지울 결과가 없고 compact 도 아니면 raw 그대로)
 */
export function stripJiraSearchEnvelope(raw: unknown, compact: boolean, onDropped?: (count: number) => void): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const envelope = raw as { content?: unknown; isError?: unknown };
  if (envelope.isError === true || !Array.isArray(envelope.content) || envelope.content.length === 0) return raw;
  const first = envelope.content[0] as { type?: unknown; text?: unknown } | null;
  if (!first || first.type !== "text" || typeof first.text !== "string") return raw;
  let payload: unknown;
  try {
    payload = JSON.parse(first.text);
  } catch {
    return raw;
  }
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { results?: unknown }).results)) {
    return raw;
  }
  const record = payload as Record<string, unknown> & { results: unknown[] };
  const kept = record.results.filter((item) => !isJiraResult(item));
  const dropped = record.results.length - kept.length;
  if (dropped > 0) onDropped?.(dropped);
  // 지울 jira 결과가 없고 compact 로 줄일 필요도 없으면 서버 응답을 다시 만들지 않는다
  if (!compact && dropped === 0) return raw;
  const next = compact
    ? { resultCount: kept.length, results: kept.map(toCompactResult) }
    : {
        ...record,
        ...(Object.prototype.hasOwnProperty.call(record, "resultCount") ? { resultCount: kept.length } : {}),
        results: kept,
      };
  return {
    ...envelope,
    content: [{ ...first, text: JSON.stringify(next, null, 2) }, ...envelope.content.slice(1)],
  };
}
