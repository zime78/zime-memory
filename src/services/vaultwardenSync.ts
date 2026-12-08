/**
 * Vaultwarden(Bitwarden 호환) 자동 동기화 서비스
 * secrets store 저장/수정/삭제 시 Vaultwarden에 비동기로 동기화한다.
 * 실패 시 인메모리 큐에 저장하여 주기적으로 재시도한다.
 */

import * as crypto from "crypto";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { config } from "../config.js";
import { info, warn, error as logError } from "../utils/logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const QUEUE_FILE = join(__dirname, "..", "..", "data", "vault-sync-queue.json");

// ---------------------------------------------------------------------------
// 타입 정의
// ---------------------------------------------------------------------------

/** 동기화 대상 시크릿 인자 */
export interface SyncSecretArgs {
  /** zime-memory 시크릿 ID */
  id: string;
  /** 시크릿 이름 */
  name: string;
  /** 시크릿 값 (평문) */
  value: string;
  /** 시크릿 유형 (api-key, token, password 등) */
  secretType: string;
  /** 서비스 이름 */
  service?: string;
  /** 태그 목록 */
  tags?: string[];
  /** 비고 */
  notes?: string;
}

/** 동기화 큐 항목 */
interface VaultSyncQueueItem {
  action: "upsert" | "delete";
  /** 시크릿 이름 (삭제 시 cipher 검색에 사용) */
  name: string;
  /** upsert 시 전달할 원본 인자 */
  args?: SyncSecretArgs;
  retries: number;
  addedAt: number;
}

/** 로그인 응답에서 캐시하는 토큰 정보 */
interface TokenCache {
  accessToken: string;
  /** 만료 시각 (Unix ms) */
  expiresAt: number;
  /** 사용자 암호화 키 (enc + mac, 각 32 바이트) */
  encKey: Buffer;
  macKey: Buffer;
}

// ---------------------------------------------------------------------------
// Vaultwarden 설정 (config.ts의 Zod 검증을 거친 값 사용)
// ---------------------------------------------------------------------------

/** config.vaultwarden에서 설정을 가져온다. baseUrl 후행 슬래시를 제거한다. */
function getVaultConfig() {
  const v = config.vaultwarden;
  return {
    enabled: v.enabled,
    baseUrl: v.baseUrl.replace(/\/$/, ""),
    email: v.email,
    password: v.password,
    clientId: v.clientId,
    clientSecret: v.clientSecret,
    folderId: v.folderId,
    syncOnSave: v.syncOnSave,
  };
}

// ---------------------------------------------------------------------------
// 인메모리 큐 및 타이머
// ---------------------------------------------------------------------------

/** 재시도 큐 */
const syncQueue: VaultSyncQueueItem[] = [];

/** 큐 최대 크기 */
const MAX_QUEUE_SIZE = 500;

/** 최대 재시도 횟수 */
const MAX_RETRIES = 3;

/** 재시도 타이머 ID */
let retryTimer: ReturnType<typeof setInterval> | null = null;

/** 재시도 주기 (30초) */
const RETRY_INTERVAL_MS = 30_000;

// ---------------------------------------------------------------------------
// 서비스 가용성 상태
// ---------------------------------------------------------------------------

/** 서비스 가용성 상태 (null = 미확인, true/false = health check 결과) */
let serviceAvailable: boolean | null = null;

// ---------------------------------------------------------------------------
// 토큰 캐시
// ---------------------------------------------------------------------------

/** 캐시된 인증 토큰 및 사용자 키 */
let tokenCache: TokenCache | null = null;

// ---------------------------------------------------------------------------
// E2EE 암호화 헬퍼
// ---------------------------------------------------------------------------

/**
 * HKDF-Expand 전용 구현 (Extract 없이 Expand만 수행)
 * crypto.hkdfSync 는 Extract+Expand 전체를 수행하므로 사용 불가.
 * Bitwarden 프로토콜은 masterKey를 PRK로 그대로 사용한다.
 */
function hkdfExpand(prk: Buffer, info: string, length: number): Buffer {
  const hashLen = 32;
  const n = Math.ceil(length / hashLen);
  let okm = Buffer.alloc(0);
  let t = Buffer.alloc(0);
  for (let i = 1; i <= n; i++) {
    t = crypto
      .createHmac("sha256", prk)
      .update(Buffer.concat([t, Buffer.from(info, "utf8"), Buffer.from([i])]))
      .digest();
    okm = Buffer.concat([okm, t]);
  }
  return okm.subarray(0, length);
}

/**
 * 마스터 키를 PBKDF2로 파생한다.
 * @param password 마스터 패스워드 (평문)
 * @param email    Vaultwarden 계정 이메일 (salt 역할)
 */
function deriveMasterKey(password: string, email: string): Buffer {
  return crypto.pbkdf2Sync(password, email.toLowerCase(), 600_000, 32, "sha256");
}

/**
 * 마스터 패스워드 해시를 파생한다 (로그인 API 전송용).
 * @param masterKey deriveMasterKey 결과
 * @param password  원본 마스터 패스워드
 */
function deriveMasterPasswordHash(masterKey: Buffer, password: string): string {
  const hash = crypto.pbkdf2Sync(masterKey, password, 1, 32, "sha256");
  return hash.toString("base64");
}

/**
 * masterKey로부터 encKey(32) + macKey(32) = 64 바이트를 파생한다.
 * HKDF-Expand 를 두 번 호출하여 각각 32 바이트씩 구한다.
 */
function deriveStretchedKeys(masterKey: Buffer): { encKey: Buffer; macKey: Buffer } {
  const encKey = hkdfExpand(masterKey, "enc", 32);
  const macKey = hkdfExpand(masterKey, "mac", 32);
  return { encKey, macKey };
}

/**
 * Bitwarden CipherString 형식 "2.{iv_b64}|{ct_b64}|{mac_b64}" 을 복호화한다.
 * AES-256-CBC + HMAC-SHA256 검증.
 */
function decryptCipherString(
  cipherString: string,
  encKey: Buffer,
  macKey: Buffer,
): Buffer {
  // "2." 접두사 확인 후 분리
  const withoutPrefix = cipherString.startsWith("2.") ? cipherString.slice(2) : cipherString;
  const parts = withoutPrefix.split("|");
  if (parts.length !== 3) {
    throw new Error(`지원하지 않는 CipherString 형식: ${cipherString.slice(0, 20)}`);
  }
  const [ivB64, ctB64, macB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const ct = Buffer.from(ctB64, "base64");
  const mac = Buffer.from(macB64, "base64");

  // HMAC-SHA256 검증 (iv + ct)
  const expectedMac = crypto
    .createHmac("sha256", macKey)
    .update(Buffer.concat([iv, ct]))
    .digest();
  if (!crypto.timingSafeEqual(expectedMac, mac)) {
    throw new Error("HMAC 검증 실패: 키가 잘못되었거나 데이터가 변조되었습니다.");
  }

  // AES-256-CBC 복호화
  const decipher = crypto.createDecipheriv("aes-256-cbc", encKey, iv);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * 평문 버퍼를 Bitwarden CipherString 형식으로 암호화한다.
 * "2.{iv_b64}|{ct_b64}|{mac_b64}"
 */
function encryptToString(plaintext: string, encKey: Buffer, macKey: Buffer): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-256-cbc", encKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const mac = crypto
    .createHmac("sha256", macKey)
    .update(Buffer.concat([iv, ct]))
    .digest();
  return `2.${iv.toString("base64")}|${ct.toString("base64")}|${mac.toString("base64")}`;
}

// ---------------------------------------------------------------------------
// Vaultwarden API 클라이언트
// ---------------------------------------------------------------------------

/**
 * Vaultwarden에 로그인하고 액세스 토큰 및 사용자 암호화 키를 반환한다.
 * 성공 시 tokenCache를 갱신한다.
 */
async function login(): Promise<TokenCache> {
  const cfg = getVaultConfig();

  // HTTP 평문 전송 경고 (localhost 제외)
  if (cfg.baseUrl.startsWith("http://") && !cfg.baseUrl.includes("localhost") && !cfg.baseUrl.includes("127.0.0.1")) {
    warn("[VAULT] Vaultwarden URL이 HTTP입니다. 인증 정보가 평문으로 전송됩니다. HTTPS 사용을 권장합니다.");
  }

  const masterKey = deriveMasterKey(cfg.password, cfg.email);

  // Personal API Key 방식 (grant_type=client_credentials, 2FA 우회)
  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    scope: "api",
    deviceType: "14",
    deviceName: "zime-memory",
    deviceIdentifier: "zime-memory-mcp",
  });

  const res = await fetch(`${cfg.baseUrl}/identity/connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Vaultwarden 로그인 실패 (${res.status}): ${text.slice(0, 200)}`);
  }

  const json = await res.json() as {
    access_token: string;
    expires_in: number;
    Key: string;
  };

  // 사용자 키 복호화: 스트레치 키로 암호화된 사용자 키를 복호화
  const { encKey: stretchedEnc, macKey: stretchedMac } = deriveStretchedKeys(masterKey);
  const userKeyBuf = decryptCipherString(json.Key, stretchedEnc, stretchedMac);

  // 복호화된 사용자 키에서 enc(32) + mac(32) 분리
  const userEncKey = userKeyBuf.subarray(0, 32);
  const userMacKey = userKeyBuf.subarray(32, 64);

  const cache: TokenCache = {
    accessToken: json.access_token,
    expiresAt: Date.now() + (json.expires_in - 60) * 1000, // 60초 여유
    encKey: userEncKey,
    macKey: userMacKey,
  };
  tokenCache = cache;
  return cache;
}

/**
 * 유효한 토큰 캐시를 반환한다. 만료됐으면 재로그인한다.
 */
async function getTokenCache(): Promise<TokenCache> {
  if (tokenCache && Date.now() < tokenCache.expiresAt) {
    return tokenCache;
  }
  return login();
}

/**
 * Vaultwarden API를 호출하는 공통 헬퍼.
 * 401 응답 시 토큰을 갱신하고 한 번 재시도한다.
 */
async function vaultFetch(
  path: string,
  options: RequestInit,
  retry = true,
): Promise<Response> {
  const cache = await getTokenCache();
  const headers = {
    ...(options.headers ?? {}),
    Authorization: `Bearer ${cache.accessToken}`,
  };

  const cfg = getVaultConfig();
  const res = await fetch(`${cfg.baseUrl}${path}`, { ...options, headers });

  if (res.status === 401 && retry) {
    // 토큰 만료: 캐시 초기화 후 재시도
    tokenCache = null;
    return vaultFetch(path, options, false);
  }
  return res;
}

// ---------------------------------------------------------------------------
// Cipher 조회 / upsert / 삭제
// ---------------------------------------------------------------------------

/**
 * 이름→ID 인메모리 캐시 (TTL 기반, fetchAllCiphers 호출 최소화)
 */
let cipherNameCache: Map<string, string> | null = null;
let cipherCacheTimestamp = 0;
const CIPHER_CACHE_TTL_MS = 5 * 60 * 1000; // 5분

/**
 * 현재 계정의 전체 cipher 목록을 가져온다.
 * 캐시가 유효하면 재사용, 만료 시 API를 재호출한다.
 */
async function fetchAllCiphers(
  encKey: Buffer,
  macKey: Buffer,
  forceRefresh = false,
): Promise<Array<{ id: string; name: string }>> {
  const now = Date.now();
  if (!forceRefresh && cipherNameCache && (now - cipherCacheTimestamp) < CIPHER_CACHE_TTL_MS) {
    return Array.from(cipherNameCache.entries()).map(([name, id]) => ({ id, name }));
  }

  const res = await vaultFetch("/api/ciphers", { method: "GET" });
  if (!res.ok) {
    throw new Error(`cipher 목록 조회 실패 (${res.status})`);
  }
  const json = await res.json() as { data?: Array<Record<string, string>>; Data?: Array<Record<string, string>> };

  const newCache = new Map<string, string>();
  const result: Array<{ id: string; name: string }> = [];
  const items = json.data ?? json.Data ?? [];
  for (const item of items) {
    try {
      const cipherName = item.name ?? item.Name;
      const cipherId = item.id ?? item.Id;
      if (!cipherName || !cipherId) continue;
      const decrypted = decryptCipherString(cipherName, encKey, macKey);
      const name = decrypted.toString("utf8");
      newCache.set(name, cipherId);
      result.push({ id: cipherId, name });
    } catch (err) {
      warn("[VAULTWARDEN] cipher 이름 복호화 실패:", (err as Error).message);
    }
  }

  cipherNameCache = newCache;
  cipherCacheTimestamp = now;
  return result;
}

/**
 * 이름으로 cipher ID를 검색한다. 캐시 우선, 없으면 리프레시 후 재검색.
 */
async function findCipherIdByName(
  name: string,
  encKey: Buffer,
  macKey: Buffer,
): Promise<string | undefined> {
  // 캐시에서 먼저 조회
  if (cipherNameCache && (Date.now() - cipherCacheTimestamp) < CIPHER_CACHE_TTL_MS) {
    const cached = cipherNameCache.get(name);
    if (cached) return cached;
  }
  // 캐시 미스 시 강제 리프레시
  const ciphers = await fetchAllCiphers(encKey, macKey, true);
  return ciphers.find((c) => c.name === name)?.id;
}

/**
 * 시크릿 정보를 Bitwarden Login Cipher 형식으로 변환하고 암호화하여 반환한다.
 */
function buildCipherPayload(
  args: SyncSecretArgs,
  encKey: Buffer,
  macKey: Buffer,
  folderId?: string,
): Record<string, unknown> {
  // notes 필드: JSON으로 메타데이터 포함
  const notesObj: Record<string, unknown> = {
    zimeMemoryId: args.id,
    secretType: args.secretType,
  };
  if (args.tags && args.tags.length > 0) notesObj.tags = args.tags;
  if (args.notes) notesObj.notes = args.notes;
  const notesPlain = JSON.stringify(notesObj, null, 2);

  return {
    type: 1, // Login
    name: encryptToString(args.name, encKey, macKey),
    notes: encryptToString(notesPlain, encKey, macKey),
    folderId: folderId ?? null,
    favorite: false,
    reprompt: 0,
    login: {
      username: args.service ? encryptToString(args.service, encKey, macKey) : null,
      password: encryptToString(args.value, encKey, macKey),
      uris: [],
    },
    fields: [],
  };
}

/**
 * Vaultwarden에 cipher를 upsert(생성 또는 수정)한다.
 * 동일한 이름의 cipher가 있으면 PUT, 없으면 POST.
 */
async function upsertCipher(args: SyncSecretArgs): Promise<boolean> {
  try {
    const cache = await getTokenCache();
    const cfg = getVaultConfig();
    const payload = buildCipherPayload(args, cache.encKey, cache.macKey, cfg.folderId);

    const existingId = await findCipherIdByName(args.name, cache.encKey, cache.macKey);

    let res: Response;
    if (existingId) {
      // 기존 cipher 수정
      res = await vaultFetch(`/api/ciphers/${existingId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    } else {
      // 신규 cipher 생성
      res = await vaultFetch("/api/ciphers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logError(`Vaultwarden cipher upsert 실패 [${args.name}] (${res.status}): ${text.slice(0, 200)}`);
      return false;
    }

    // 캐시 무효화 (생성/수정 후 name→ID 매핑이 변경됨)
    cipherNameCache = null;
    info(`Vaultwarden cipher ${existingId ? "수정" : "생성"} 완료: ${args.name}`);
    return true;
  } catch (err) {
    logError(`Vaultwarden cipher upsert 에러 [${args.name}]: ${err}`);
    return false;
  }
}

/**
 * 이름으로 Vaultwarden cipher를 찾아 삭제한다.
 * 해당 이름의 cipher가 없으면 성공으로 처리한다.
 */
async function deleteCipherByName(name: string): Promise<boolean> {
  try {
    const cache = await getTokenCache();
    const cipherId = await findCipherIdByName(name, cache.encKey, cache.macKey);

    if (!cipherId) {
      warn(`Vaultwarden cipher 삭제 대상 없음: ${name}`);
      return true; // 이미 없으면 성공으로 간주
    }

    const res = await vaultFetch(`/api/ciphers/${cipherId}`, { method: "DELETE" });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logError(`Vaultwarden cipher 삭제 실패 [${name}] (${res.status}): ${text.slice(0, 200)}`);
      return false;
    }

    cipherNameCache = null;
    info(`Vaultwarden cipher 삭제 완료: ${name}`);
    return true;
  } catch (err) {
    logError(`Vaultwarden cipher 삭제 에러 [${name}]: ${err}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 큐 영속화 (프로세스 재시작 시 데이터 손실 방지)
// ---------------------------------------------------------------------------

/** 큐를 JSON 파일에 저장한다 */
function saveQueue(): void {
  try {
    const dir = dirname(QUEUE_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(QUEUE_FILE, JSON.stringify(syncQueue), "utf8");
  } catch {
    /* 저장 실패는 무시 - 인메모리 큐는 유지됨 */
  }
}

/** 파일에서 큐를 복원한다 (모듈 초기화 시 호출) */
function loadQueue(): void {
  try {
    if (!existsSync(QUEUE_FILE)) return;
    const data = JSON.parse(readFileSync(QUEUE_FILE, "utf8"));
    if (Array.isArray(data)) {
      syncQueue.push(...data.slice(0, MAX_QUEUE_SIZE));
      if (syncQueue.length > 0) {
        info(`[VAULT] 영속 큐에서 ${syncQueue.length}건 복원`);
        ensureRetryTimer();
      }
    }
  } catch {
    /* 복원 실패는 무시 */
  }
}

// 모듈 로드 시 큐 복원
loadQueue();

// ---------------------------------------------------------------------------
// 큐 관리
// ---------------------------------------------------------------------------

/** 큐에 항목을 추가한다 (최대 크기 초과 시 오래된 것부터 폐기) */
function enqueue(item: VaultSyncQueueItem): void {
  if (syncQueue.length >= MAX_QUEUE_SIZE) {
    syncQueue.shift();
  }
  syncQueue.push(item);
  saveQueue();
  ensureRetryTimer();
}

/** 재시도 타이머가 없으면 시작한다 */
function ensureRetryTimer(): void {
  if (retryTimer) return;
  retryTimer = setInterval(() => {
    processRetryQueue().catch((err) =>
      logError(`Vaultwarden 재시도 큐 처리 에러: ${err}`),
    );
  }, RETRY_INTERVAL_MS);
}

/** 큐에 쌓인 항목을 재시도한다 */
async function processRetryQueue(): Promise<number> {
  if (syncQueue.length === 0) {
    if (retryTimer) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
    return 0;
  }

  let processed = 0;
  const remaining: VaultSyncQueueItem[] = [];

  for (const item of syncQueue) {
    let success = false;

    if (item.action === "upsert" && item.args) {
      success = await upsertCipher(item.args);
    } else if (item.action === "delete") {
      success = await deleteCipherByName(item.name);
    }

    if (success) {
      processed++;
    } else if (item.retries < MAX_RETRIES) {
      remaining.push({ ...item, retries: item.retries + 1 });
    } else {
      logError(
        `Vaultwarden 동기화 포기 [${item.action}:${item.name}] (${MAX_RETRIES}회 재시도 실패)`,
      );
    }
  }

  // 큐 교체 및 영속화
  syncQueue.length = 0;
  syncQueue.push(...remaining);
  saveQueue();

  if (processed > 0) {
    info(`Vaultwarden 재시도 큐: ${processed}건 처리, ${remaining.length}건 남음`);
  }

  return processed;
}

// ---------------------------------------------------------------------------
// 공개 API
// ---------------------------------------------------------------------------

/**
 * Vaultwarden 서비스 health check — GET /api/alive (5초 타임아웃)
 */
async function checkVaultwardenHealth(): Promise<boolean> {
  try {
    const cfg = getVaultConfig();
    if (!cfg.enabled || !cfg.baseUrl) return false;
    const resp = await fetch(`${cfg.baseUrl}/api/alive`, {
      signal: AbortSignal.timeout(5000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/**
 * 초기화 시 1회 호출. 서비스 미응답 시 전체 세션 동안 동기화 비활성
 */
export async function initVaultwarden(): Promise<boolean> {
  const cfg = getVaultConfig();
  if (!cfg.enabled) {
    serviceAvailable = false;
    return false;
  }
  serviceAvailable = await checkVaultwardenHealth();
  if (serviceAvailable) {
    info("[VAULTWARDEN] 서비스 연결 확인 — 동기화 활성");
  } else {
    warn("[VAULTWARDEN] 서비스 미응답 — 동기화 비활성 (secrets는 SQLCipher에만 저장)");
  }
  return serviceAvailable;
}

/**
 * Vaultwarden 동기화가 활성화되어 있는지 확인한다.
 * serviceAvailable이 null(미확인)이거나 false이면 비활성으로 처리한다.
 */
export function isVaultwardenEnabled(): boolean {
  if (serviceAvailable === null || serviceAvailable === false) return false;
  const cfg = getVaultConfig();
  return cfg.enabled && cfg.syncOnSave && !!cfg.baseUrl;
}

/**
 * 시크릿을 Vaultwarden에 동기화한다 (fire-and-forget).
 * 실패 시 큐에 추가하여 주기적으로 재시도한다.
 */
export async function syncSecret(secret: SyncSecretArgs): Promise<void> {
  if (!isVaultwardenEnabled()) return; // 조용히 skip (에러 아님)

  const success = await upsertCipher(secret);
  if (!success) {
    enqueue({ action: "upsert", name: secret.name, args: secret, retries: 0, addedAt: Date.now() });
  }
}

/**
 * Vaultwarden에서 이름으로 cipher를 삭제한다 (fire-and-forget).
 * 실패 시 큐에 추가하여 주기적으로 재시도한다.
 */
export async function deleteVaultwardenCipher(name: string): Promise<void> {
  if (!isVaultwardenEnabled()) return; // 조용히 skip (에러 아님)

  const success = await deleteCipherByName(name);
  if (!success) {
    enqueue({ action: "delete", name, retries: 0, addedAt: Date.now() });
  }
}

/**
 * 다수의 시크릿을 Vaultwarden에 일괄 동기화한다.
 * 각 시크릿을 순차 upsert하고 성공/실패 건수를 반환한다.
 */
export async function syncAllSecrets(
  secrets: SyncSecretArgs[],
): Promise<{ synced: number; failed: number }> {
  if (!isVaultwardenEnabled()) return { synced: 0, failed: 0 };

  let synced = 0;
  let failed = 0;

  for (const secret of secrets) {
    const ok = await upsertCipher(secret);
    if (ok) {
      synced++;
    } else {
      failed++;
      enqueue({ action: "upsert", name: secret.name, args: secret, retries: 0, addedAt: Date.now() });
    }
  }

  info(`Vaultwarden 일괄 동기화 완료: 성공 ${synced}건, 실패 ${failed}건`);
  return { synced, failed };
}

/**
 * 재시도 타이머를 시작한다 (서버 초기화 시 호출).
 */
export function startRetryTimer(): void {
  ensureRetryTimer();
}

/**
 * 재시도 타이머를 정지한다 (서버 종료 시 호출).
 */
export function stopRetryTimer(): void {
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}
