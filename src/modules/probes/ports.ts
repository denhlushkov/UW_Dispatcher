import type { Monitor, MonitorId } from '../catalog/index.js';
import type { CheckResult } from './domain/check-result.js';
import type { CheckStats } from './domain/stats.js';

/**
 * Output port of probes. The composition root plugs incident-engine in here, which keeps
 * the dependency arrow pointing upstream (incident-engine -> probes, never the reverse). The
 * monitor is passed along because the state machine needs its policy, and probes already has
 * it loaded: re-reading it per check would be one extra query on the hottest path.
 */
export type CheckResultHandler = (result: CheckResult, monitor: Monitor) => Promise<void>;

/** What probes needs from catalog (structurally satisfied by catalog's MonitorsService). */
export interface MonitorSource {
  findActive(id: MonitorId): Promise<Monitor | null>;
  requireOwned(id: MonitorId): Promise<Monitor>;
  listSchedulable(): Promise<Pick<Monitor, 'id' | 'intervalSeconds'>[]>;
}

export interface TimeRange {
  from: Date;
  to: Date;
}

export interface ChecksRepository {
  insert(result: CheckResult): Promise<void>;
  /** Newest first, `from <= checkedAt < to`. */
  history(monitorId: MonitorId, range: TimeRange, limit: number): Promise<CheckResult[]>;
  /** From raw results; the range must lie inside the raw retention window. */
  stats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats>;
  /** From hourly rollups: ranges reaching past raw retention (SC-08). */
  rollupStats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats>;
}

/** SC-09: partitions ahead, hourly rollups, retention. */
export interface TimeSeriesMaintenance {
  /** Make sure storage for the coming days exists. Returns names of created partitions. */
  prepare(today: Date, daysAhead: number): Promise<string[]>;
  /** Roll up one UTC day into hourly buckets; idempotent. Returns the number of buckets. */
  rollupDay(day: Date): Promise<number>;
  /** UTC days that still hold raw results and lie entirely before `cutoff`. */
  rawDaysBefore(cutoff: Date): Promise<Date[]>;
  /** Drops the raw results of one UTC day (DROP of its partition). */
  dropDay(day: Date): Promise<void>;
}
