/**
 * 환경 변수 기반 설정 모듈
 * Zod로 환경 변수를 검증하고 타입 안전한 설정 객체를 내보낸다.
 */

import path from "path";
import { homedir, tmpdir } from "os";
import { z } from "zod";

/** 임베딩 모델별 벡터 차원 수 매핑 */
const embeddingModels: Record<string, number> = {
  "bge-m3": 1024,
  "mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ": 1024,
  "nomic-embed-text": 768,
  "mxbai-embed-large": 1024,
  "snowflake-arctic-embed": 1024,
  "all-minilm": 384,
};

/** Qwen3 Embedding 검색 품질을 위한 권장 query instruction. */
const QWEN3_EMBEDDING_MODEL = "mlx-community/Qwen3-Embedding-0.6B-4bit-DWQ";
export const QWEN3_QUERY_PREFIX =
  "Instruct: Given a user query, retrieve the most relevant personal memory, conversation, technical note, or procedure that answers it\nQuery: ";

/** 환경 변수 스키마 정의 */
const envSchema = z.object({
  /** Qdrant 연결 */
  QDRANT_URL: z.string().optional().default("http://localhost:6333"),
  COLLECTION_NAME: z.string().optional().default("memories"),
  QDRANT_API_KEY: z.string().optional(),

  /** 임베딩 프로바이더 선택: openai(기본, OpenAI 호환), local, off */
  EMBEDDING_PROVIDER: z
    .enum(["openai", "local", "off"])
    .optional()
    .default("openai"),

  /** 프로바이더 공통 임베딩 모델명 */
  EMBEDDING_MODEL: z.string().optional().default("bge-m3"),

  /** OpenAI 호환 임베딩 API (MLX Core 포함) */
  EMBEDDING_BASE_URL: z.string().optional().default("http://localhost:11234/v1"),
  EMBEDDING_API_KEY: z.string().optional(),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().optional(),
  EMBEDDING_SEND_DIMENSIONS: z.string().optional().default("false"),
  EMBEDDING_QUERY_PREFIX: z.string().optional(),
  EMBEDDING_DOCUMENT_PREFIX: z.string().optional().default(""),
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().positive().optional().default(60_000),

  /** 로컬 임베딩 모델 (local 모드 전용) */
  LOCAL_EMBEDDING_MODEL: z
    .string()
    .optional()
    .default("Xenova/all-MiniLM-L6-v2"),

  /**
   * 텍스트 생성 LLM 모델명 (선택).
   * 현재 코드 경로에서 참조하는 곳이 없다 — memory_summarize 는 수집한 메모리를
   * 호출자 AI 에게 그대로 넘겨 요약시키므로 로컬 LLM 의존성이 없다.
   * 외부 도구가 값을 읽어갈 수 있어 키 자체는 유지한다.
   */
  LLM_MODEL: z.string().optional().default(""),

  /** 백업 설정 */
  NAS_BACKUP_PATH: z.string().optional(),
  ZIME_SAFETY_BACKUP_DIR: z
    .string()
    .refine((value) => path.isAbsolute(value), {
      message: "ZIME_SAFETY_BACKUP_DIR must be an absolute path",
    })
    .optional(),
  BACKUP_INTERVAL_HOURS: z.coerce.number().optional().default(6),
  DISABLE_LOCAL_BACKUP: z.string().optional(),
  // SOFT_DELETE_RETENTION_DAYS 는 아래 envSchema.extend 에서 정의한다 (C18: 미설정 = 자동 purge 없음, 양의 정수만)
  MAX_QDRANT_SNAPSHOTS: z.coerce.number().optional().default(20),
  MAX_NAS_BACKUPS: z.coerce.number().optional().default(20),

  /**
   * zime-memory-api HTTP 서버 (Stage 1.0 — API 게이트웨이 도입).
   * mac mini 컨테이너에서 노출하며 노트북·맥미니 양쪽 CLI 가 동일 endpoint 를 호출한다.
   * `ZIME_API_KEY` 미설정 시 서버는 부팅을 거부한다 (인증 우회 방지).
   */
  ZIME_API_PORT: z.coerce.number().int().min(1).max(65535).optional().default(7330),
  ZIME_API_HOST: z.string().optional().default("0.0.0.0"),
  ZIME_API_KEY: z.string().optional(),
  ZIME_API_URL: z.string().optional(),

  /**
   * `/tools/*` 요청 body 크기 상한 (bytes). 기본 80MB.
   * MinIO 파일이 base64 인라인(×1.34 오버헤드)으로 전송되므로 실효 파일 상한은
   * `min(MINIO_MAX_FILE_SIZE, ZIME_API_BODY_LIMIT_BYTES / 1.34)` 이다.
   * 0 또는 빈 값 불가 — 양의 정수만 허용하며 위반 시 config 로드 단계에서 부팅 실패한다.
   * `MINIO_MAX_FILE_SIZE` 의 "0 = 무제한" 관례는 여기에 적용되지 않는다.
   * 상한 캡(512MiB, `.max()`) — 오타(예: 0 하나 추가로 800MB) 로 인해 P2-1 OOM 방어선이
   * 조용히 무력화되는 것을 막기 위한 안전장치. 캡을 초과하는 값은 config 로드 단계(zod parse)에서
   * 즉시 부팅 실패하므로, 런타임 중 잘못된 상한으로 서비스가 뜨는 일은 없다.
   */
  ZIME_API_BODY_LIMIT_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .max(512 * 1024 * 1024)
    .optional()
    .default(80 * 1024 * 1024),

  /**
   * 작업 큐 + daemon worker 설정 (Phase 2 ~ 4).
   * - `ZIME_ASYNC_SYNC`: 기본 true (Phase 4 부터 ON). `"false"` / `"0"` 명시 시에만 OFF.
   *   daemon 미활성 시 CLI 측 `isDaemonAlive` 검사가 자동으로 sync fallback 으로 강등한다.
   * - `ZIME_DAEMON_HEARTBEAT_TIMEOUT_MS`: heartbeat stale 검출 임계값 (ms). 기본 30000.
   * - `ZIME_JOB_QUEUE_DIR`: 큐 영속 디렉토리. 기본 `~/.zime-memory/data/queue`.
   * - `ZIME_JOB_WORKER_INTERVAL_MS`: worker dequeue polling 간격 (ms). 기본 1000.
   * - `ZIME_DAEMON_SHUTDOWN_TIMEOUT_MS`: graceful shutdown 시 in-flight job 대기 타임아웃 (ms). 기본 30000.
   * - `ZIME_DAEMON_LOCK_STALE_MS`: daemon.lock 파일 stale 판정 임계값 (ms). 기본 30000.
   */
  ZIME_ASYNC_SYNC: z.string().optional(),
  ZIME_DAEMON_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().optional().default(30000),
  ZIME_JOB_QUEUE_DIR: z.string().optional(),
  ZIME_JOB_WORKER_INTERVAL_MS: z.coerce.number().int().optional().default(1000),
  ZIME_DAEMON_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().optional().default(30000),
  ZIME_DAEMON_LOCK_STALE_MS: z.coerce.number().int().optional().default(30000),

  /** 공개 Docker 파일 저장 위치. 미설정 시 기존 MinIO 설정을 사용한다. */
  ZIME_LOCAL_OBJECT_DIR: z.string().trim().min(1).optional(),

  /** MinIO 오브젝트 스토리지 */
  MINIO_ENDPOINT: z.string().optional().default("localhost"),
  MINIO_PORT: z.coerce.number().optional().default(9000),
  MINIO_USE_SSL: z.string().optional(),
  MINIO_ACCESS_KEY: z.string().optional(),
  MINIO_SECRET_KEY: z.string().optional(),
  MINIO_IMAGES_BUCKET: z.string().optional().default("zime-memory-images"),
  MINIO_FILES_BUCKET: z.string().optional().default("zime-memory-files"),
  MINIO_RETENTION_DAYS: z.coerce.number().optional().default(30),
  MINIO_PRESIGNED_EXPIRY: z.coerce.number().optional().default(3600),
  /**
   * 업로드 최대 파일 크기 (bytes). 기본 50MB(안전한 기본값 유지, 0 이하 = 무제한).
   * base64 인라인 전송(×1.34 오버헤드)이므로 실효 상한은
   * `min(MINIO_MAX_FILE_SIZE, ZIME_API_BODY_LIMIT_BYTES / 1.34)` 로 더 낮은 쪽에 의해 결정된다.
   */
  MINIO_MAX_FILE_SIZE: z.coerce.number().optional().default(50 * 1024 * 1024),
  /** 로컬 CLI filePath 입력 허용 루트 목록 (path.delimiter 구분) */
  ZIME_FILE_READ_ROOTS: z.string().optional(),

  /** SQLCipher 암호화 DB */
  SQLCIPHER_DB_PATH: z.string().optional(),
  ZIME_ENCRYPTION_KEY: z.string().optional(),

  /** SSH 원격 백업 (시크릿 2중화) */
  SSH_BACKUP_HOST: z.string().optional(),
  SSH_BACKUP_PATH: z.string().optional().default("~/zime-memory-backup"),
  SSH_BACKUP_MAX_SNAPSHOTS: z.coerce.number().optional().default(20),

  /** 읽기 캐시 (원격 접속 모드용) */
  CACHE_ENABLED: z.string().optional(),
  CACHE_DB_PATH: z.string().optional(),
  CACHE_MAX_AGE_DAYS: z.coerce.number().optional().default(7),
  CACHE_MAX_ENTRIES: z.coerce.number().optional().default(2000),
  CACHE_PRUNE_INTERVAL_HOURS: z.coerce.number().optional().default(12),

  /** Typesense 전문 검색 (옵션, 하이브리드 검색용) */
  TYPESENSE_ENABLED: z.string().optional().default("true"),
  TYPESENSE_URL: z.string().optional().default("http://localhost:8108"),
  TYPESENSE_API_KEY: z.string().optional(),
  TYPESENSE_COLLECTION_PREFIX: z.string().optional().default("zime"),

  /** jira-mem federated 검색 (옵션, 외부 jira-mem-api 통합 검색용) */
  JIRA_MEM_ENABLED: z.string().optional().default("false"),
  JIRA_MEM_URL: z.string().optional().default("http://jira-mem-api:7331"),
  JIRA_MEM_API_KEY: z.string().optional(),

  /** Vaultwarden 자동 동기화 (옵션, secrets 저장 시 Vaultwarden에도 동기화) */
  VAULTWARDEN_ENABLED: z.string().optional().default("false"),
  VAULTWARDEN_URL: z.string().url().optional(),
  VAULTWARDEN_EMAIL: z.string().optional(),
  VAULTWARDEN_PASSWORD: z.string().optional(),
  VAULTWARDEN_CLIENT_ID: z.string().optional(),
  VAULTWARDEN_CLIENT_SECRET: z.string().optional(),
  VAULTWARDEN_FOLDER_ID: z.string().optional(),
  VAULTWARDEN_SYNC_ON_SAVE: z.string().optional().default("true"),
}).extend({
  /**
   * soft-delete 자동 영구삭제 보존 기간 (일). 사용자 결정(C18): 미설정 = 자동 purge 없음(무기한 보존, 기본).
   * 설정하면 양의 정수만 허용한다 — 빈 문자열(과거 coerce 로 0 = 즉시 전부 purge)·0·음수·소수·문자·공백 섞인 값은
   * config 로드 단계에서 부팅을 막는다(fail-closed). 운영 .env 의 365000 은 유효하고, 오류 안내는 줄 삭제 대신 365000 유지를 권한다(RF2 — 이전 빌드는 미설정 = 30일 purge).
   * (위 객체의 줄 번호를 인용하는 운영 문서 앵커를 흔들지 않으려고 extend 로 뒤에 둔다.)
   */
  SOFT_DELETE_RETENTION_DAYS: z
    .string()
    .regex(/^\d+$/, "SOFT_DELETE_RETENTION_DAYS 는 양의 정수(일)로 설정하세요 — 전환 기간에는 365000 유지(CHANGELOG 전환 안전망)")
    .transform(Number)
    .refine((days) => Number.isSafeInteger(days) && days >= 1, {
      message: "SOFT_DELETE_RETENTION_DAYS 는 1 이상의 정수(일)로 설정하세요 — 전환 기간에는 365000 유지(CHANGELOG 전환 안전망)",
    })
    .optional(),
});

/** 환경 변수 파싱 (알 수 없는 키는 무시) */
const env = envSchema.parse(process.env);

const embeddingModel = env.EMBEDDING_MODEL;
const embeddingDimensions =
  env.EMBEDDING_DIMENSIONS ?? embeddingModels[embeddingModel] ?? 1024;

export const config = {
  /** Qdrant 벡터 데이터베이스 연결 설정 */
  qdrant: {
    url: env.QDRANT_URL,
    collectionName: env.COLLECTION_NAME,
    apiKey: env.QDRANT_API_KEY,
    /**
     * Qdrant 클라이언트 요청 타임아웃 (ms).
     * 호스트 메모리 압박으로 Qdrant(Docker) 가 순간 연결을 못 받을 때 bare fetch/
     * client 호출이 무한 hang 하는 것을 방지한다. 기본 15초 (QDRANT_TIMEOUT_MS 로 override).
     */
    timeoutMs: Number(process.env.QDRANT_TIMEOUT_MS) || 15_000,
  },

  /** 임베딩 프로바이더 설정 */
  embedding: {
    /** 프로바이더 종류: "openai" | "local" | "off" */
    provider: env.EMBEDDING_PROVIDER as "openai" | "local" | "off",
    /** 프로바이더 공통 모델명과 벡터 차원 */
    model: embeddingModel,
    dimensions: embeddingDimensions,
    /** 로컬 임베딩 모델 (local 모드 전용) */
    localModel: env.LOCAL_EMBEDDING_MODEL,
    /** query/document 입력 변환 계약 */
    queryPrefix:
      (env.EMBEDDING_QUERY_PREFIX && env.EMBEDDING_QUERY_PREFIX.length > 0
        ? env.EMBEDDING_QUERY_PREFIX
        : undefined) ??
      (embeddingModel === QWEN3_EMBEDDING_MODEL ? QWEN3_QUERY_PREFIX : ""),
    documentPrefix: env.EMBEDDING_DOCUMENT_PREFIX,
    /** OpenAI 호환 API 설정 (MLX Core 포함) */
    openai: {
      baseUrl: env.EMBEDDING_BASE_URL.replace(/\/+$/, ""),
      apiKey: env.EMBEDDING_API_KEY,
      sendDimensions: env.EMBEDDING_SEND_DIMENSIONS === "true",
      timeoutMs: env.EMBEDDING_TIMEOUT_MS,
    },
  },

  /** 텍스트 생성 LLM 설정 (선택사항, 현재 내부 코드에서는 사용하지 않는다) */
  /** 태그는 Claude가 memory_save 호출 시 직접 제공하므로 autoTag용 LLM은 불필요하다. */
  /** 요약(memory_summarize)도 호출자 AI가 수행하므로 로컬 LLM 을 요구하지 않는다. */
  llm: {
    model: env.LLM_MODEL,
  },

  /** 임베딩 모델 매핑 (모델 전환 시 참조) */
  embeddingModels,

  /** 백업 설정 */
  backup: {
    /** NAS 백업 경로 (선택, 미설정 시 NAS 복사 비활성) */
    nasPath: env.NAS_BACKUP_PATH,
    /**
     * SQLCipher 로컬 안전백업 경로. 운영 소스/NAS 볼륨과 분리해 mount open 지연을 피한다.
     * 기본: ~/.zime-memory/data/safety-backups
     */
    safetyBackupDir:
      env.ZIME_SAFETY_BACKUP_DIR ||
      path.join(homedir(), ".zime-memory", "data", "safety-backups"),
    /** 자동 백업 주기 (시간 단위, 기본 6시간) */
    intervalHours: env.BACKUP_INTERVAL_HOURS,
    /** 로컬 안전 백업 활성화 여부 (기본: true, NAS 없이도 safetyBackupDir에 저장) */
    localBackupEnabled: env.DISABLE_LOCAL_BACKUP !== "true",
    /** soft delete 보존 기간 (일). undefined = 자동 영구삭제 없음(무기한 보존, 기본 — C18) */
    softDeleteRetentionDays: env.SOFT_DELETE_RETENTION_DAYS,
    /** Qdrant 스냅샷 최대 보관 수 (기본 20) */
    maxQdrantSnapshots: env.MAX_QDRANT_SNAPSHOTS,
    /** NAS 디렉토리별 백업 최대 보관 수 (기본 20) */
    maxNasBackups: env.MAX_NAS_BACKUPS,
    /**
     * 통합 백업 1회의 개별 네트워크 연산(스냅샷 다운로드 등) 타임아웃 (ms).
     * 무응답 Qdrant 에서 백업이 이벤트 루프를 장시간 점유해 daemon heartbeat 가
     * stale → watchdog 재시작을 유발했던 이슈 대응. 기본 180초 (BACKUP_OP_TIMEOUT_MS 로 override).
     */
    opTimeoutMs: Number(process.env.BACKUP_OP_TIMEOUT_MS) || 180_000,
  },

  /** MinIO 오브젝트 스토리지 연결 설정 (이미지/파일 바이너리 저장) */
  minio: {
    localObjectDir: env.ZIME_LOCAL_OBJECT_DIR,
    /** MinIO 엔드포인트 (호스트명, 프로토콜 제외) */
    endPoint: env.MINIO_ENDPOINT,
    /** MinIO 포트 */
    port: env.MINIO_PORT,
    /** SSL 사용 여부 */
    useSSL: env.MINIO_USE_SSL === "true",
    /** MinIO 접근 키 (필수, 미설정 시 images/files store 비활성) */
    accessKey: env.MINIO_ACCESS_KEY,
    /** MinIO 비밀 키 (필수, 미설정 시 images/files store 비활성) */
    secretKey: env.MINIO_SECRET_KEY,
    /** 이미지 버킷명 */
    imagesBucket: env.MINIO_IMAGES_BUCKET,
    /** 파일 버킷명 */
    filesBucket: env.MINIO_FILES_BUCKET,
    /**
     * Object Lock 기본 보존 기간 (일, 기본 30일). 삭제·purge 주기가 아니다 — initMinio 가 images/files 버킷의
     * 기본 GOVERNANCE 보존 규칙으로 (재)적용해, 새로 올라온 오브젝트 버전을 이 기간 동안 삭제·덮어쓰기에서 보호한다.
     */
    retentionDays: env.MINIO_RETENTION_DAYS,
    /** presigned URL 유효 기간 (초, 기본 1시간) */
    presignedExpiry: env.MINIO_PRESIGNED_EXPIRY,
    /** 업로드 최대 파일 크기 (bytes, 기본 50MB) */
    maxFileSize: env.MINIO_MAX_FILE_SIZE,
    /**
     * filePath 입력 허용 루트. 기본은 현재 작업 디렉토리와 OS tmp 디렉토리.
     *
     * 트레이드오프(P3-11): tmpdir() 포함은 타 앱의 임시 민감 파일까지 읽기 표면에
     * 들어가는 단점이 있으나, 스킬 업로드 흐름(SKILL.md "filePath 화이트리스트" —
     * 외부 자료를 `cp ... "$TMPDIR/…"` 로 스테이징 후 업로드)이 $TMPDIR 에 명시적으로
     * 의존하므로 기본값에서 유지한다. 표면을 좁히려면 ZIME_FILE_READ_ROOTS 에
     * path.delimiter 구분 목록을 명시 지정하면 기본값(cwd+tmpdir)을 완전히 대체한다.
     */
    fileReadRoots:
      env.ZIME_FILE_READ_ROOTS && env.ZIME_FILE_READ_ROOTS.trim() !== ""
        ? env.ZIME_FILE_READ_ROOTS
            .split(path.delimiter)
            .map((p) => p.trim())
            .filter(Boolean)
        : [process.cwd(), tmpdir()],
  },

  /** SQLCipher 암호화 데이터베이스 설정 (시크릿 저장) */
  sqlcipher: {
    /** DB 파일 경로 (절대경로 사용 — CWD에 따라 다른 DB를 참조하는 문제 방지) */
    dbPath:
      env.SQLCIPHER_DB_PATH ||
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "..",
        "data",
        "secrets.db"
      ),
    /** 암호화 키 (필수, 미설정 시 secrets store 비활성) */
    encryptionKey: env.ZIME_ENCRYPTION_KEY,
  },

  /** SSH 원격 백업 설정 (시크릿 2중화 — 순수 백업 목적) */
  sshBackup: {
    /** 원격 백업 대상 SSH 호스트 (미설정 시 ZIME_SSH_HOST 사용) */
    host: env.SSH_BACKUP_HOST || process.env.ZIME_SSH_HOST,
    /** 원격 백업 저장 경로 */
    path: env.SSH_BACKUP_PATH,
    /** 원격 스냅샷 최대 보관 수 */
    maxSnapshots: env.SSH_BACKUP_MAX_SNAPSHOTS,
  },

  /** Typesense 전문 검색 설정 (옵션, 하이브리드 검색용) */
  typesense: {
    /** 활성화 여부 (기본 true, API 키 미설정 시 자동 비활성) */
    enabled: env.TYPESENSE_ENABLED === "true" && !!env.TYPESENSE_API_KEY,
    /** Typesense 서버 URL */
    url: env.TYPESENSE_URL,
    /** API 키 (필수, 미설정 시 비활성) */
    apiKey: env.TYPESENSE_API_KEY || "",
    /** 컬렉션 이름 접두사 (기본: zime) */
    collectionPrefix: env.TYPESENSE_COLLECTION_PREFIX,
  },

  /** jira-mem federated 검색 설정 (옵션, 외부 jira-mem-api 통합 검색용) */
  jiraMem: {
    /** 활성화 여부 (기본 false, ENABLED=true 이고 API 키 설정 시 활성) */
    enabled: env.JIRA_MEM_ENABLED === "true" && !!env.JIRA_MEM_API_KEY,
    /** jira-mem-api 서버 URL (컨테이너 DNS, 기본 http://jira-mem-api:7331) */
    url: env.JIRA_MEM_URL,
    /** Bearer 인증 API 키 (필수, 미설정 시 비활성) */
    apiKey: env.JIRA_MEM_API_KEY || "",
  },

  /** Vaultwarden 자동 동기화 설정 (옵션, secrets 저장 시 Vaultwarden 동기화) */
  vaultwarden: {
    /** 활성화 여부 (기본 false, URL·이메일·비밀번호 설정 시 활성) */
    enabled:
      env.VAULTWARDEN_ENABLED === "true" &&
      !!env.VAULTWARDEN_URL &&
      !!env.VAULTWARDEN_EMAIL &&
      !!env.VAULTWARDEN_PASSWORD,
    /** Vaultwarden API URL (HTTP 직접 접근) */
    baseUrl: env.VAULTWARDEN_URL ?? "",
    /** 로그인 이메일 */
    email: env.VAULTWARDEN_EMAIL || "",
    /** 마스터 비밀번호 */
    password: env.VAULTWARDEN_PASSWORD || "",
    /** 동기화 대상 폴더 ID (선택) */
    folderId: env.VAULTWARDEN_FOLDER_ID,
    /** 저장 시 자동 동기화 여부 (기본 true) */
    syncOnSave: env.VAULTWARDEN_SYNC_ON_SAVE !== "false",
    /** Personal API Key — client_id (2FA 우회) */
    clientId: env.VAULTWARDEN_CLIENT_ID || "",
    /** Personal API Key — client_secret */
    clientSecret: env.VAULTWARDEN_CLIENT_SECRET || "",
  },

  /**
   * 작업 큐 + daemon worker 설정 (Phase 2).
   * `memorySave/Update` 가 본 저장 직후 후속 작업(embedding 재계산)을 큐에 위임할지 여부를 제어한다.
   * `enabled=false` 시 embedding 을 호출 시점에 인라인 계산하는 동기 흐름을 유지한다.
   */
  asyncSync: {
    /**
     * 큐 분기 활성 여부 — 기본 true (Phase 4 부터 ON, daemon 미활성 시 자동 sync fallback).
     * `ZIME_ASYNC_SYNC=false|0` 명시 시에만 OFF (escape hatch).
     */
    enabled: (() => {
      const raw = env.ZIME_ASYNC_SYNC;
      if (raw === undefined) return true;
      const normalized = raw.trim().toLowerCase();
      if (normalized === "false" || normalized === "0") return false;
      return true;
    })(),
    /** daemon heartbeat stale 검출 임계값 (ms). 기본 30000. */
    heartbeatTimeoutMs: env.ZIME_DAEMON_HEARTBEAT_TIMEOUT_MS,
    /** 큐 영속 디렉토리. 기본 `~/.zime-memory/data/queue`. */
    queueDir:
      env.ZIME_JOB_QUEUE_DIR ||
      path.join(homedir(), ".zime-memory", "data", "queue"),
    /** worker dequeue polling 간격 (ms). 기본 1000. */
    workerIntervalMs: env.ZIME_JOB_WORKER_INTERVAL_MS,
    /**
     * graceful shutdown 시 현재 처리 중인 job 의 markDone 까지 대기하는 타임아웃 (ms).
     * 초과 시 강제 종료 경고 후 exit. 기본 30000.
     */
    shutdownTimeoutMs: env.ZIME_DAEMON_SHUTDOWN_TIMEOUT_MS,
    /**
     * daemon.lock 파일 stale 판정 임계값 (ms).
     * lock 보유자 PID 가 죽었고 mtime 이 이 값보다 오래되면 stale 로 간주, 새 daemon 이 덮어쓴다.
     * 기본 30000.
     */
    lockStaleMs: env.ZIME_DAEMON_LOCK_STALE_MS,
  },

  /** 읽기 캐시 설정 (원격 접속 모드용, 오프라인 폴백) */
  /**
   * zime-memory-api HTTP 서버 설정 (Stage 1.0).
   * mac mini 컨테이너에서 부팅 시 사용하며, CLI 의 --remote 모드도 url/key 를 참조한다.
   */
  api: {
    /** 서버 바인딩 포트 (기본 7330) */
    port: env.ZIME_API_PORT,
    /** 서버 바인딩 호스트 (기본 0.0.0.0 — Tailscale·LAN 노출 전제) */
    host: env.ZIME_API_HOST,
    /** Bearer 인증 키. 미설정 시 server.ts 부팅 거부. */
    key: env.ZIME_API_KEY,
    /** 클라이언트(CLI --remote) 가 호출할 API base URL */
    url: env.ZIME_API_URL,
    /**
     * `/tools/*` 요청 body 크기 상한 (bytes, 기본 80MB, 상한 캡 512MiB — envSchema 참고).
     * base64 인라인 전송(×1.34 오버헤드) 이므로 실효 파일 상한은
     * `min(minio.maxFileSize, bodyLimitBytes / 1.34)` 이다.
     */
    bodyLimitBytes: env.ZIME_API_BODY_LIMIT_BYTES,
  },

  cache: {
    /** 캐시 활성화 여부 (기본 false, 원격 접속 클라이언트에서 true로 설정) */
    enabled: env.CACHE_ENABLED === "true",
    /** 캐시 DB 파일 경로 */
    dbPath:
      env.CACHE_DB_PATH ||
      path.join(
        path.dirname(new URL(import.meta.url).pathname),
        "..",
        "data",
        "cache.db"
      ),
    /** 캐시 최대 보관 일수 (기본 7일) */
    maxAgeDays: env.CACHE_MAX_AGE_DAYS,
    /** 캐시 최대 항목 수 (기본 2000) */
    maxEntries: env.CACHE_MAX_ENTRIES,
    /** 캐시 프루닝 주기 (시간 단위, 기본 12시간) */
    pruneIntervalHours: env.CACHE_PRUNE_INTERVAL_HOURS,
  },
};
