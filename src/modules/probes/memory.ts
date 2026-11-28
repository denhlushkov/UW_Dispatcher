import type { MonitorId } from '../catalog/index.js';
import { defer } from '../../shared/defer.js';
import { addDays, HOUR_MS, startOfUtcDay, startOfUtcHour } from '../../shared/time.js';
import type { CheckResult } from './domain/check-result.js';
import { percentileCont, type CheckStats } from './domain/stats.js';
import type { ChecksRepository, TimeRange, TimeSeriesMaintenance } from './ports.js';

interface Rollup extends CheckStats {
  monitorId: MonitorId;
  bucket: Date;
}

function aggregate(results: readonly CheckResult[]): CheckStats {
  const latencies = results
    .flatMap((r) => (r.latencyMs === null ? [] : [r.latencyMs]))
    .sort((a, b) => a - b);
  return {
    total: results.length,
    up: results.filter((r) => r.outcome === 'up').length,
    slow: results.filter((r) => r.outcome === 'slow').length,
    fail: results.filter((r) => r.outcome === 'fail').length,
    latencyP50Ms: percentileCont(latencies, 0.5),
    latencyP95Ms: percentileCont(latencies, 0.95),
  };
}

/**
 * Hourly percentiles cannot be merged exactly; a total-weighted mean is the approximation
 * that the PostgreSQL implementation uses as well.
 */
export function mergeRollups(rollups: readonly CheckStats[]): CheckStats {
  const sum = (pick: (r: CheckStats) => number): number =>
    rollups.reduce((acc, r) => acc + pick(r), 0);
  const weighted = (pick: (r: CheckStats) => number | null): number | null => {
    const rows = rollups.filter((r) => pick(r) !== null && r.total > 0);
    const weight = rows.reduce((acc, r) => acc + r.total, 0);
    return weight === 0
      ? null
      : Math.round(rows.reduce((acc, r) => acc + (pick(r) ?? 0) * r.total, 0) / weight);
  };
  return {
    total: sum((r) => r.total),
    up: sum((r) => r.up),
    slow: sum((r) => r.slow),
    fail: sum((r) => r.fail),
    latencyP50Ms: weighted((r) => r.latencyP50Ms),
    latencyP95Ms: weighted((r) => r.latencyP95Ms),
  };
}

/** In-memory time series: the same contract as the partitioned PostgreSQL tables. */
class MemoryTimeSeries implements ChecksRepository, TimeSeriesMaintenance {
  private readonly results: CheckResult[] = [];
  private readonly rollups = new Map<string, Rollup>();

  insert(result: CheckResult): Promise<void> {
    return defer(() => {
      this.results.push(structuredClone(result));
    });
  }

  history(monitorId: MonitorId, range: TimeRange, limit: number): Promise<CheckResult[]> {
    return defer(() =>
      this.inRange(monitorId, range)
        .sort((a, b) => b.checkedAt.getTime() - a.checkedAt.getTime())
        .slice(0, limit)
        .map((r) => structuredClone(r)),
    );
  }

  stats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats> {
    return defer(() => aggregate(this.inRange(monitorId, range)));
  }

  rollupStats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats> {
    return defer(() =>
      mergeRollups(
        [...this.rollups.values()].filter(
          (r) => r.monitorId === monitorId && r.bucket >= range.from && r.bucket < range.to,
        ),
      ),
    );
  }

  prepare(): Promise<string[]> {
    return Promise.resolve([]);
  }

  rollupDay(day: Date): Promise<number> {
    return defer(() => {
      const from = startOfUtcDay(day);
      const to = addDays(from, 1);
      const groups = new Map<string, CheckResult[]>();
      for (const r of this.results) {
        if (r.checkedAt < from || r.checkedAt >= to) continue;
        const key = `${r.monitorId}|${startOfUtcHour(r.checkedAt).getTime()}`;
        groups.set(key, [...(groups.get(key) ?? []), r]);
      }
      for (const [key, rows] of groups) {
        const [monitorId = '', bucketMs = '0'] = key.split('|');
        this.rollups.set(key, {
          ...aggregate(rows),
          monitorId: monitorId as MonitorId,
          bucket: new Date(Number(bucketMs)),
        });
      }
      return groups.size;
    });
  }

  rawDaysBefore(cutoff: Date): Promise<Date[]> {
    return defer(() => {
      const days = new Set(
        this.results
          .filter((r) => r.checkedAt < startOfUtcDay(cutoff))
          .map((r) => startOfUtcDay(r.checkedAt).getTime()),
      );
      return [...days].sort((a, b) => a - b).map((ms) => new Date(ms));
    });
  }

  dropDay(day: Date): Promise<void> {
    return defer(() => {
      const from = startOfUtcDay(day).getTime();
      const remaining = this.results.filter(
        (r) => r.checkedAt.getTime() < from || r.checkedAt.getTime() >= from + 24 * HOUR_MS,
      );
      this.results.splice(0, this.results.length, ...remaining);
    });
  }

  private inRange(monitorId: MonitorId, range: TimeRange): CheckResult[] {
    return this.results.filter(
      (r) => r.monitorId === monitorId && r.checkedAt >= range.from && r.checkedAt < range.to,
    );
  }
}

export function createMemoryTimeSeries(): {
  checks: ChecksRepository;
  maintenance: TimeSeriesMaintenance;
} {
  const store = new MemoryTimeSeries();
  return { checks: store, maintenance: store };
}
