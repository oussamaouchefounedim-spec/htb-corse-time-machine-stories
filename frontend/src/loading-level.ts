/** Keep map overload colours aligned with the backend analysis thresholds. */
export type LoadingLevelCode = 0 | 1 | 2;

export function loadingLevelCode(pct: number | null | undefined, highLoadPct: number, overloadPct: number): LoadingLevelCode {
  if (pct == null || !Number.isFinite(pct) || !Number.isFinite(highLoadPct) || !Number.isFinite(overloadPct)) return 0;
  if (pct >= overloadPct) return 2;
  if (pct >= highLoadPct) return 1;
  return 0;
}
