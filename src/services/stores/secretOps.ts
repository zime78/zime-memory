/**
 * secrets store 연산
 * SQLCipher 암호화 DB에 비밀값을 저장한다.
 */

import { saveSecret } from "../sqlcipherService.js";
import {
  isVaultwardenEnabled,
  syncSecret as vaultwardenSyncSecret,
} from "../vaultwardenSync.js";
import { error as logError } from "../../utils/logger.js";
import type { RouteResult } from "../../types/index.js";
import { ensureSqlcipherReady } from "../lazyInit.js";

/** secrets store 저장 — SQLCipher만
 *
 * CLI v3.0.0 단발 호출 경로에선 main.ts 가 SQLCipher 를 선제 초기화하지 않는다.
 * hard-purge/restore 와 동일한 lazy-init 패턴으로 여기서 한 번 시도한다.
 * 이에 따라 saveSecretEntry 는 async 함수가 되었다 (호출자는 await 필요).
 */
export async function saveSecretEntry(args: {
  name: string;
  value: string;
  secretType: string;
  service?: string;
  tags?: string[];
  notes?: string;
  expiresAt?: string;
}): Promise<RouteResult> {
  await ensureSqlcipherReady();
  const result = saveSecret({
    name: args.name,
    value: args.value,
    secretType: args.secretType,
    service: args.service,
    tags: args.tags,
    notes: args.notes,
    expiresAt: args.expiresAt,
  });

  // Vaultwarden 동기화 (fire-and-forget, 실패해도 저장은 성공)
  if (isVaultwardenEnabled()) {
    vaultwardenSyncSecret({
      id: result.id,
      name: args.name,
      value: args.value,
      secretType: args.secretType,
      service: args.service,
      tags: args.tags,
      notes: args.notes,
    }).catch((err) => logError("[VAULTWARDEN] 동기화 실패:", err));
  }

  return { id: result.id, store: "secrets" };
}
