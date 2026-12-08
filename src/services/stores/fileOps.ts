/**
 * images/files store 연산
 * 원본은 오브젝트 저장소에 저장하고 설명과 메타데이터는 Qdrant에 기록한다.
 */

import { randomUUID as uuidv4 } from "node:crypto";
import fs from "fs/promises";
import path from "path";
import { buildEmbeddingMetadata, generateEmbedding } from "../embeddingService.js";
import { upsertMemory } from "../qdrantService.js";
import {
  uploadObject,
  deleteObject as deleteMinioObject,
  resolveBucket,
} from "../minioService.js";
import { config } from "../../config.js";
import { isOnline, handleNetworkError } from "../connectionMonitor.js";
import { error as logError } from "../../utils/logger.js";
import type { MemoryPayload, RouteResult } from "../../types/index.js";
import { firstContainingRoot, rejectSymlink } from "../../utils/pathGuard.js";
import { ensureMinioReady } from "../lazyInit.js";

/**
 * 파일 크기가 설정된 상한(`config.minio.maxFileSize`)을 초과했을 때 throw 되는 전용 에러.
 * 일반 `Error` 와 구분되는 `name`/`code` 를 가져, 호출자(`api/routes/tools.ts`)가
 * 문자열 메시지 정규식 매칭 없이 `instanceof` 로 클라이언트 오류(413)와 서버 오류(500)를 분리할 수 있다.
 */
export class FileSizeExceededError extends Error {
  /** 식별 코드 (name 과 별개로 안정적인 매칭 키를 제공) */
  public readonly code = "file_size_exceeded" as const;
  /** 실제 업로드 파일 크기 (bytes) */
  public readonly actualBytes: number;
  /** 설정된 상한 (bytes) */
  public readonly limitBytes: number;

  constructor(actualBytes: number, limitBytes: number) {
    super(`파일 크기(${actualBytes} bytes)가 제한(${limitBytes} bytes)을 초과합니다.`);
    this.name = "FileSizeExceededError";
    this.actualBytes = actualBytes;
    this.limitBytes = limitBytes;
  }
}

/**
 * 파일 데이터를 Buffer로 변환한다.
 * base64 문자열 또는 로컬 파일 경로를 지원한다.
 */
async function resolveFileData(args: {
  fileData?: string;
  filePath?: string;
}): Promise<Buffer> {
  let buffer: Buffer;
  if (args.fileData) {
    buffer = Buffer.from(args.fileData, "base64");
  } else if (args.filePath) {
    const resolved = path.resolve(args.filePath);
    /* P2-3: 최종 구성요소가 symlink면 즉시 거부 — 허용 루트 검사 후
     * 실제 읽기 사이의 link 교체(TOCTOU) 우회까지 차단 (루트 내부 대상 link 포함 strict 거부) */
    rejectSymlink(resolved, "filePath");
    const root = firstContainingRoot(config.minio.fileReadRoots, resolved);
    if (!root) {
      throw new Error(
        `허용되지 않은 파일 경로입니다: ${args.filePath}. ` +
          `허용 루트: ${config.minio.fileReadRoots.map((p) => path.resolve(p)).join(", ")}`
      );
    }
    buffer = await fs.readFile(resolved);
  } else {
    throw new Error("fileData 또는 filePath 중 하나를 제공해야 합니다.");
  }

  /* H2: 파일 크기 제한 — 메모리 소진 방지 (0 또는 음수 = 무제한)
   * config.minio.maxFileSize 는 zod default 로 항상 number 이므로 `?? 50*1024*1024` 폴백은
   * 도달 불가능한 코드였다 — 제거(동작 변화 없음). */
  const maxSize = config.minio.maxFileSize;
  if (maxSize > 0 && buffer.length > maxSize) {
    throw new FileSizeExceededError(buffer.length, maxSize);
  }

  return buffer;
}

/** 파일 확장자를 MIME 타입에서 추출한다 */
function getExtension(mimeType: string, originalName?: string): string {
  if (originalName) {
    const ext = path.extname(originalName);
    if (ext) return ext;
  }
  const mimeMap: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "application/json": ".json",
    "application/zip": ".zip",
  };
  return mimeMap[mimeType] || ".bin";
}

/** images/files store 저장 — MinIO 바이너리 + Qdrant 메타 이중 쓰기 */
export async function saveFile(args: {
  store: "images" | "files";
  fileData?: string;
  filePath?: string;
  mimeType: string;
  originalName?: string;
  description: string;
  tags?: string[];
  category?: string;
  priority?: string;
  resolution?: { width: number; height: number };
}): Promise<RouteResult> {
  /* 오프라인 시 쓰기 차단 */
  if (config.cache.enabled && !isOnline()) {
    throw new Error("오프라인 모드에서는 파일 저장 작업을 수행할 수 없습니다. SSH 터널 연결을 확인하세요.");
  }

  await ensureMinioReady();

  try {
    const id = uuidv4();
    const now = new Date().toISOString();
    const ext = getExtension(args.mimeType, args.originalName);
    const objectKey = `${id}${ext}`;
    const bucket = resolveBucket(args.store);
    const buffer = await resolveFileData(args);

    /* 임베딩에 실패했을 때 연결되지 않은 원본이 남지 않도록 먼저 계산한다. */
    const vector = await generateEmbedding(args.description, "document");

    /* 원본을 저장하고 Qdrant에 메타데이터를 기록한다. */
    const { etag, size } = await uploadObject(bucket, objectKey, buffer, {
      mimeType: args.mimeType,
      originalName: args.originalName || `file${ext}`,
      memoryId: id,
    });

    /* 3. Qdrant에 메타데이터 저장 */
    const payload: MemoryPayload = {
      content: args.description,
      title: args.originalName,
      tags: args.tags || [],
      category: (args.category as MemoryPayload["category"]) || "reference",
      priority: (args.priority as MemoryPayload["priority"]) || "medium",
      status: "published",
      createdAt: now,
      updatedAt: now,
      store: args.store,
      objectKey,
      originalName: args.originalName || `file${ext}`,
      mimeType: args.mimeType,
      fileSize: size,
      bucket,
      description: args.description,
      resolution: args.resolution,
      ...buildEmbeddingMetadata("synced"),
    };

    try {
      await upsertMemory(id, vector, payload);
    } catch (err) {
      /* Qdrant 실패 시 MinIO 오브젝트 롤백 */
      logError(`Qdrant upsert 실패, MinIO 롤백: ${objectKey}`);
      try {
        await deleteMinioObject(bucket, objectKey);
      } catch (rollbackErr) {
        logError(`MinIO 롤백 실패: ${rollbackErr}`);
      }
      throw err;
    }

    return { id, store: args.store, objectKey, bucket, etag, size };
  } catch (err) {
    handleNetworkError(err, "파일 저장");
  }
}
