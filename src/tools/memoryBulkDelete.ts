/**
 * memory_bulk_delete 도구
 * 필터 기반으로 메모리를 일괄 삭제한다.
 * 비어 있지 않은 필터 조건이 최소 하나 필요하며(빈 태그 목록·공백 태그는 필터가 아님), 전체 삭제를 방지한다.
 * 값이 모두 공백인 태그 필터는 다른 필터가 있어도 거부한다(태그 조건이 빠져 삭제 범위가 넓어지지 않게).
 */

import { z } from "zod";
import { countByFilter, deleteByFilter } from "../services/qdrantService.js";
import { localBackupQdrant } from "../services/safetyService.js";
import { jsonResponse, errorResponse } from "../utils/response.js";

/**
 * 태그 필터에서 공백뿐인 값(`""`·`"  "`)을 버리고, 남는 태그가 없으면 필터 없음(undefined)으로 본다.
 * `--tags ,`(CSV 분할 후 빈 배열)·`tags: []` 가 "필터 있음"으로 refine 을 통과해 store 전체를 지우던 결함(C1)을
 * 막는다(공백뿐인 값은 이전 빌드에서 원문 일치라 대개 0건이었다). 남는 태그는 원문 그대로 둔다 — 저장·list·search 는
 * 태그를 trim 하지 않으므로 여기서만 trim 하면 `' foo '` 요청이 `'foo'` 항목을 지우는 대상 전환이 생긴다(RF15/F3).
 * 공백 값이 섞인 입력(`['', 'foo']`)은 공백 값을 버려 `'foo'` 만 매칭한다(이전 빌드는 `''` 태그 항목도 매칭해 더 넓었다).
 *
 * @param tags - 입력 태그 목록 (없으면 undefined)
 * @returns 공백뿐이 아닌 태그 목록(원문 그대로) 또는 undefined
 */
function normalizeTagFilter(tags: string[] | undefined): string[] | undefined {
  const kept = (tags ?? []).filter((tag) => tag.trim().length > 0);
  return kept.length > 0 ? kept : undefined;
}

/** 빈 필터 거부 문구 — 스키마 refine 과 원격 모드 CLI 사전 가드(src/cli/adapter.ts)가 같은 문구를 쓴다 */
export const EMPTY_BULK_DELETE_FILTER_MESSAGE =
  "비어 있지 않은 필터 조건이 최소 하나 필요합니다 (빈 태그 목록은 필터가 아님 — 전체 삭제 방지)";

/** 공백뿐인 태그 필터 거부 문구 — 스키마 tags refine 과 원격 모드 CLI 사전 가드가 같은 문구를 쓴다 */
export const BLANK_TAG_FILTER_MESSAGE =
  "공백뿐인 태그 값은 필터가 아닙니다 — 태그 조건이 빠져 삭제 범위가 넓어지지 않도록 거부합니다 (태그로 거르지 않으려면 tags 를 빼세요)";

/**
 * 태그 필터가 비어 있지 않은데 값이 모두 공백뿐인지 판정한다(`['']`·`['  ', '']`, CLI `--tags ''`).
 * normalizeTagFilter 는 이런 태그 필터를 통째로 버리므로, category·priority 와 함께 주면 태그 조건 없이 그 필터만으로
 * 지워 이전 빌드(공백 원문 일치, 대개 0건)와 list 로 확인한 대상보다 넓게 영구 삭제한다 — 그래서 다른 필터가 있어도 거부한다.
 * 빈 배열(`[]`, CLI `--tags ,`)은 이전 빌드처럼 "태그 필터 없음"이다(다른 필터가 없으면 isEmptyBulkDeleteFilter 가 거부).
 * 원시 인자의 tags 가 문자열 배열이 아니면 형식 오류이고 모든 API 버전의 스키마가 거부하므로 해당하지 않는다고 본다.
 *
 * @param input - 스키마 입력 또는 원격 호출 원시 인자
 * @returns 비어 있지 않은 태그 목록의 값이 모두 공백이면 true
 */
export function hasBlankOnlyTagFilter(input: { tags?: unknown }): boolean {
  const { tags } = input;
  if (!Array.isArray(tags) || tags.length === 0 || !tags.every((tag) => typeof tag === "string")) return false;
  return normalizeTagFilter(tags) === undefined;
}

/**
 * 일괄 삭제 입력의 대상 필터가 비어 있는지 판정한다 — category·priority 가 없고, tags 가 없거나
 * normalizeTagFilter 뒤 남는 태그가 없으면 비어 있다(= store 전체 삭제가 될 입력).
 * 스키마 refine(파싱 뒤 값)과 원격 모드 CLI 사전 가드(파싱 전 원시 인자)가 같은 규칙을 쓰게 한다 —
 * 구버전 API(0.2.10 이하)는 빈 tags 를 필터로 통과시켜 store 전체를 지우므로 원격 CLI 가 호출 전에 막는다(RF1).
 * 원시 인자의 tags 가 문자열 배열이 아니면 형식 오류이고 모든 API 버전의 스키마가 거부하므로 비었다고 보지 않는다.
 *
 * @param input - 스키마 파싱 결과 또는 원격 호출 원시 인자
 * @returns 대상을 좁히는 필터가 하나도 없으면 true
 */
export function isEmptyBulkDeleteFilter(input: { category?: unknown; tags?: unknown; priority?: unknown }): boolean {
  if (input.category !== undefined || input.priority !== undefined) return false;
  if (input.tags === undefined) return true;
  if (!Array.isArray(input.tags) || !input.tags.every((tag) => typeof tag === "string")) return false;
  return normalizeTagFilter(input.tags) === undefined;
}

/**
 * 일괄 삭제 입력을 거부해야 하면 그 규칙 문구를, 아니면 null 을 돌려준다 — 원격 모드 CLI 사전 가드(src/cli/adapter.ts)가
 * 스키마와 같은 판정 함수·문구로 거부하게 한다(RF1). 판정 순서도 스키마와 같다: tags 필드 refine(공백뿐인 태그)이
 * 실패하면 zod 가 객체 refine(빈 필터)까지 가지 않으므로 공백뿐인 태그를 먼저 본다.
 *
 * @param input - 원격 호출 원시 인자
 * @returns 거부 규칙 문구 또는 null
 */
export function bulkDeleteFilterRejection(input: { category?: unknown; tags?: unknown; priority?: unknown }): string | null {
  if (hasBlankOnlyTagFilter(input)) return BLANK_TAG_FILTER_MESSAGE;
  if (isEmptyBulkDeleteFilter(input)) return EMPTY_BULK_DELETE_FILTER_MESSAGE;
  return null;
}

/** memory_bulk_delete 도구의 입력 스키마 */
export const memoryBulkDeleteSchema = z
  .object({
    /** 대상 스토어 (기본: general, secrets는 bulk delete 미지원) */
    store: z.enum(["general", "images", "files"]).default("general"),
    /** 카테고리 필터 (선택) */
    category: z
      .enum(["note", "knowledge", "reference", "snippet", "decision", "custom"])
      .optional(),
    /**
     * 태그 필터 (선택, OR 조건, 원문 일치) — 공백뿐인 값은 버리고 남는 태그가 없으면 필터가 아니다.
     * 비어 있지 않은 목록의 값이 모두 공백이면 다른 필터가 있어도 거부한다(`[]` 는 태그 필터 없음)
     */
    tags: z
      .array(z.string())
      .optional()
      .refine((tags) => !hasBlankOnlyTagFilter({ tags }), { message: BLANK_TAG_FILTER_MESSAGE })
      .transform(normalizeTagFilter),
    /** 우선순위 필터 (선택) */
    priority: z.enum(["low", "medium", "high", "critical"]).optional(),
    /** 삭제 확인 문구 — "DELETE"를 입력해야 실행된다 (실수 방지) */
    confirm: z.string().optional(),
  })
  .refine((data) => !isEmptyBulkDeleteFilter(data), { message: EMPTY_BULK_DELETE_FILTER_MESSAGE });

export type MemoryBulkDeleteInput = z.infer<typeof memoryBulkDeleteSchema>;

/**
 * 필터 조건에 해당하는 메모리를 일괄 삭제한다 (Qdrant point 영구 삭제 — soft-delete 아님).
 * 삭제 전 매칭 건수를 먼저 조회하여 응답에 포함하고, 사전 스냅샷이 실패하면
 * 복구 지점 없이 지우지 않도록 삭제를 중단한다.
 *
 * @param args - 삭제 필터 조건
 * @returns MCP 응답 형식의 삭제 결과
 */
export async function memoryBulkDelete(args: MemoryBulkDeleteInput) {
  // store 필터를 항상 포함하여 다른 store의 데이터를 보호한다
  const filterOptions: { store?: string; category?: string; tags?: string[]; priority?: string } = {};
  filterOptions.store = args.store;
  if (args.category) filterOptions.category = args.category;
  if (args.tags) filterOptions.tags = args.tags;
  if (args.priority) filterOptions.priority = args.priority;

  // 삭제 전 매칭 건수 조회
  const count = await countByFilter(filterOptions);

  if (count === 0) {
    return jsonResponse({
      success: true,
      deletedCount: 0,
      filter: filterOptions,
      message: "조건에 해당하는 메모리가 없습니다",
    });
  }

  // confirm이 없으면 preview만 반환하고 실제 삭제는 하지 않는다
  if (args.confirm !== "DELETE") {
    return jsonResponse({
      success: false,
      preview: true,
      matchedCount: count,
      filter: filterOptions,
      message: `${count}건의 메모리가 삭제 대상입니다. 실제 삭제하려면 confirm: "DELETE"를 추가하세요.`,
    });
  }

  // 삭제 전 자동 백업 — hard delete 라 스냅샷이 유일한 복구 지점이므로 실패 시 삭제하지 않는다
  try {
    await localBackupQdrant("pre-bulk-delete");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return errorResponse(`사전 스냅샷 실패로 일괄 삭제를 중단했습니다: ${msg}`);
  }

  // 필터 기반 일괄 삭제
  await deleteByFilter(filterOptions);

  return jsonResponse({
    success: true,
    deletedCount: count,
    filter: filterOptions,
    message: `${count}건의 메모리가 삭제되었습니다`,
  });
}
