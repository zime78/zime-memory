/**
 * 단계별 elapsed 측정 — ZIME_TIMING=1 환경변수 활성 시만 stderr 로그.
 * 비활성 시 zero-cost (mark/measure 가 no-op).
 */
const enabled = process.env.ZIME_TIMING === "1";
const t0 = process.hrtime.bigint();
let last = t0;

export function tmark(label: string): void {
  if (!enabled) return;
  const now = process.hrtime.bigint();
  const total = Number(now - t0) / 1e6;
  const delta = Number(now - last) / 1e6;
  last = now;
  process.stderr.write(`[TIMING] +${delta.toFixed(1).padStart(7)}ms total=${total.toFixed(1).padStart(7)}ms ${label}\n`);
}
