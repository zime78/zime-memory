import path from "node:path";
import fs from "node:fs";

/**
 * 대상 경로를 실경로(realpath)로 해소한다. (P2-3 symlink 우회 차단의 핵심)
 *
 * - 대상이 존재하면 그대로 realpath 적용 (경로 중간/끝의 symlink 모두 해소).
 * - 대상이 아직 존재하지 않으면(업로드 전 검증 등) 존재하는 가장 가까운
 *   조상 디렉토리까지 상향 탐색하여 realpath를 적용하고, 미존재 잔여 구간은
 *   문자열로 이어붙인다 — 조상에 끼어 있는 symlink도 실위치 기준으로 검사된다.
 * - 파일시스템 루트까지 realpath가 전부 실패하는 이례적 상황에서는
 *   path.resolve() 정규화 결과를 그대로 반환한다 (기존 동작과 동일한 안전 폴백).
 */
export function resolveRealPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    /* ENOENT 등 — 아래에서 존재하는 조상 디렉토리를 상향 탐색 */
  }
  let current = path.dirname(resolved);
  const pending: string[] = [path.basename(resolved)];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...pending);
    } catch {
      /* 이 조상도 미존재 — 한 단계 더 위로 */
    }
    const parent = path.dirname(current);
    if (parent === current) {
      /* 루트(/)까지 도달했는데 realpath 실패 — 정규화 결과만 반환 */
      return resolved;
    }
    pending.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * root 내부 경로인지 확인한다. 단순 prefix 비교 대신 path.relative()를 사용해
 * /tmp/vault 와 /tmp/vault-evil 같은 prefix bypass를 차단한다.
 * 비교 전 root/target 양쪽을 realpath로 정규화하므로, 허용 루트 안의 symlink가
 * 루트 밖을 가리키는 우회(P2-3)도 실경로 기준으로 차단된다.
 */
export function isPathInside(root: string, target: string): boolean {
  const resolvedRoot = resolveRealPath(root);
  const resolvedTarget = resolveRealPath(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 대상이 root 내부 경로임을 강제한다. 위반 시 throw.
 * 반환값은 기존 호환을 위해 realpath가 아닌 path.resolve() 정규화 경로다
 * (내부 검사만 realpath 기준 — isPathInside 참조).
 */
export function assertPathInside(root: string, target: string, label = "path"): string {
  const resolvedTarget = path.resolve(target);
  if (!isPathInside(root, resolvedTarget)) {
    throw new Error(`${label} is outside allowed root: ${resolvedTarget}`);
  }
  return resolvedTarget;
}

/**
 * 대상 경로의 최종 구성요소가 심볼릭 링크이면 거부(throw)한다.
 * 허용 루트 검사 통과 후 실제 읽기 사이의 link 교체(TOCTOU)까지 좁히는
 * 보수적 가드 — 루트 내부를 가리키는 symlink도 일괄 거부한다(strict).
 * 미존재 경로는 통과시킨다 (존재 여부는 후속 read 단계에서 처리).
 */
export function rejectSymlink(target: string, label = "path"): void {
  const resolved = path.resolve(target);
  let stats: fs.Stats;
  try {
    stats = fs.lstatSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`${label} is a symbolic link (not allowed): ${resolved}`);
  }
}

/**
 * 허용 루트 목록 중 대상을 포함하는 첫 루트를 반환한다 (없으면 null).
 * 각 루트/대상 비교는 isPathInside와 동일하게 realpath 기준으로 수행된다.
 */
export function firstContainingRoot(roots: string[], target: string): string | null {
  for (const root of roots) {
    if (isPathInside(root, target)) return path.resolve(root);
  }
  return null;
}
