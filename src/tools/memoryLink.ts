/**
 * memory_link 도구
 * 두 메모리 간 명시적 관계를 설정한다.
 */

import { z } from "zod";
import { getMemoryById, setMemoryPayload } from "../services/qdrantService.js";
import { jsonResponse, errorResponse } from "../utils/response.js";

/** memory_link 도구의 입력 스키마 */
export const memoryLinkSchema = z.object({
  /** 관계의 출발점 메모리 UUID (필수) */
  sourceId: z.guid("유효한 UUID 형식이어야 합니다"),
  /** 관계의 도착점 메모리 UUID (필수) */
  targetId: z.guid("유효한 UUID 형식이어야 합니다"),
  /** 양방향 관계 설정 여부 (기본: true) */
  bidirectional: z.boolean().default(true),
  /** 관계 유형(선택, 1-32자). 현재 응답 에코용 — payload 저장 구조는 후속 작업에서 확장. */
  relation: z.string().min(1).max(32).optional(),
});

export type MemoryLinkInput = z.infer<typeof memoryLinkSchema>;

/**
 * 두 메모리 간 관계를 설정한다.
 * sourceId의 relatedIds에 targetId를 추가하고, 양방향이면 반대도 설정한다.
 */
export async function memoryLink(args: MemoryLinkInput) {
  if (args.sourceId === args.targetId) {
    return errorResponse("자기 자신과는 연결할 수 없습니다");
  }

  // 관계만 기록하므로 벡터를 읽거나 덮어쓸 필요가 없다.
  const [source, target] = await Promise.all([
    getMemoryById(args.sourceId),
    getMemoryById(args.targetId),
  ]);

  if (!source) {
    return errorResponse(`source 메모리를 찾을 수 없습니다 (ID: ${args.sourceId})`);
  }
  if (!target) {
    return errorResponse(`target 메모리를 찾을 수 없습니다 (ID: ${args.targetId})`);
  }

  const now = new Date().toISOString();

  // source에 target 연결 추가
  const sourcePayload = source.payload as Record<string, unknown>;
  const sourceRelated = (sourcePayload.relatedIds as string[]) || [];
  if (!sourceRelated.includes(args.targetId)) {
    sourceRelated.push(args.targetId);
  }
  await setMemoryPayload(args.sourceId, { relatedIds: sourceRelated, updatedAt: now });

  // 양방향이면 target에도 source 연결 추가
  if (args.bidirectional) {
    const targetPayload = target.payload as Record<string, unknown>;
    const targetRelated = (targetPayload.relatedIds as string[]) || [];
    if (!targetRelated.includes(args.sourceId)) {
      targetRelated.push(args.sourceId);
    }
    await setMemoryPayload(args.targetId, { relatedIds: targetRelated, updatedAt: now });
  }

  const sourceTitle = (sourcePayload.title as string) || "(제목 없음)";
  const targetTitle = (target.payload as Record<string, unknown>).title as string || "(제목 없음)";

  return jsonResponse({
    success: true,
    message: `메모리 연결 완료`,
    source: { id: args.sourceId, title: sourceTitle },
    target: { id: args.targetId, title: targetTitle },
    bidirectional: args.bidirectional,
    relation: args.relation,
  });
}
