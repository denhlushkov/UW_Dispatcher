/** Aggregates of check results over a period (SC-08). */
export interface CheckStats {
  total: number;
  up: number;
  slow: number;
  fail: number;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
}

/**
 * Continuous percentile with linear interpolation — the same definition as PostgreSQL
 * `percentile_cont`, so both storages report identical numbers. `sorted` is ascending.
 */
export function percentileCont(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  return Math.round(low + (high - low) * (position - lower));
}

/** `slow` counts as available (spec §9, open question 4). Null when nothing was checked. */
export function uptimePercent(stats: Pick<CheckStats, 'total' | 'up' | 'slow'>): number | null {
  if (stats.total === 0) return null;
  return Math.round(((stats.up + stats.slow) / stats.total) * 10_000) / 100;
}
