import { initMinio, isMinioReady } from "./minioService.js";
import { initSqlcipher, isSqlcipherReady } from "./sqlcipherService.js";

export const MINIO_NOT_READY_MESSAGE =
  "MinIO가 초기화되지 않았습니다. MINIO_ACCESS_KEY/MINIO_SECRET_KEY 환경변수를 확인하세요.";

export const SQLCIPHER_NOT_READY_MESSAGE =
  "SQLCipher가 초기화되지 않았습니다. ZIME_ENCRYPTION_KEY 환경변수를 확인하세요.";

export async function ensureMinioReady(): Promise<void> {
  if (!isMinioReady()) {
    try {
      await initMinio();
    } catch {
      /* 아래 ready 검사에서 동일 메시지로 정규화한다. */
    }
  }
  if (!isMinioReady()) {
    throw new Error(MINIO_NOT_READY_MESSAGE);
  }
}

export async function ensureSqlcipherReady(): Promise<void> {
  if (!isSqlcipherReady()) {
    try {
      await initSqlcipher();
    } catch {
      /* 아래 ready 검사에서 동일 메시지로 정규화한다. */
    }
  }
  if (!isSqlcipherReady()) {
    throw new Error(SQLCIPHER_NOT_READY_MESSAGE);
  }
}
