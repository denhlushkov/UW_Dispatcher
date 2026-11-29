import type { MonitorId } from '../catalog/index.js';
import type { Database } from '../../platform/db/database.js';
import { addDays, startOfUtcDay } from '../../shared/time.js';
import type { CheckOutcome, CheckResult, ProbeErrorCode } from './domain/check-result.js';
import type { CheckStats } from './domain/stats.js';
import type { ChecksRepository, TimeRange, TimeSeriesMaintenance } from './ports.js';

interface CheckRow {
  monitor_id: string;
  checked_at: Date;
  outcome: CheckOutcome;
  latency_ms: number | null;
  http_status: number | null;
  error_code: ProbeErrorCode | null;
}

interface StatsRow {
  total: number;
  up: number;
  slow: number;
  fail: number;
  p50: number | null;
  p95: number | null;
}

function toCheck(row: CheckRow): CheckResult {
  return {
    monitorId: row.monitor_id as MonitorId,
    checkedAt: row.checked_at,
    outcome: row.outcome,
    latencyMs: row.latency_ms,
    httpStatus: row.http_status,
    errorCode: row.error_code,
  };
}

function toStats(row: StatsRow | undefined): CheckStats {
  return {
    total: row?.total ?? 0,
    up: row?.up ?? 0,
    slow: row?.slow ?? 0,
    fail: row?.fail ?? 0,
    latencyP50Ms: row?.p50 ?? null,
    latencyP95Ms: row?.p95 ?? null,
  };
}

function isoDay(day: Date): string {
  return startOfUtcDay(day).toISOString().slice(0, 10);
}

/**
 * check_results / check_rollups_hourly (adr/0004). Every read has a condition on
 * `checked_at` (or `bucket`), so PostgreSQL prunes partitions outside the period.
 */
class PgTimeSeries implements ChecksRepository, TimeSeriesMaintenance {
  constructor(private readonly db: Database) {}

  async insert(result: CheckResult): Promise<void> {
    await this.db.query(
      'checks.insert',
      (sql) => sql`
        insert into check_results (monitor_id, checked_at, outcome, latency_ms, http_status, error_code)
        values (${result.monitorId}, ${result.checkedAt}, ${result.outcome}, ${result.latencyMs},
          ${result.httpStatus}, ${result.errorCode})`,
    );
  }

  async history(monitorId: MonitorId, range: TimeRange, limit: number): Promise<CheckResult[]> {
    const rows = await this.db.query(
      'checks.history',
      (sql) => sql<CheckRow[]>`
        select monitor_id, checked_at, outcome, latency_ms, http_status, error_code
        from check_results
        where monitor_id = ${monitorId} and checked_at >= ${range.from} and checked_at < ${range.to}
        order by checked_at desc
        limit ${limit}`,
    );
    return rows.map(toCheck);
  }

  async stats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats> {
    const [row] = await this.db.query(
      'checks.stats',
      (sql) => sql<StatsRow[]>`
        select count(*)::int as total,
          (count(*) filter (where outcome = 'up'))::int as up,
          (count(*) filter (where outcome = 'slow'))::int as slow,
          (count(*) filter (where outcome = 'fail'))::int as fail,
          round(percentile_cont(0.5) within group (order by latency_ms))::int as p50,
          round(percentile_cont(0.95) within group (order by latency_ms))::int as p95
        from check_results
        where monitor_id = ${monitorId} and checked_at >= ${range.from} and checked_at < ${range.to}`,
    );
    return toStats(row);
  }

  /** Hourly percentiles cannot be merged exactly: a total-weighted mean, like `mergeRollups`. */
  async rollupStats(monitorId: MonitorId, range: TimeRange): Promise<CheckStats> {
    const [row] = await this.db.query(
      'checks.rollup-stats',
      (sql) => sql<StatsRow[]>`
        select coalesce(sum(total), 0)::int as total, coalesce(sum(up), 0)::int as up,
          coalesce(sum(slow), 0)::int as slow, coalesce(sum(fail), 0)::int as fail,
          round(sum(latency_p50_ms::numeric * total) filter (where latency_p50_ms is not null)
            / nullif(sum(total) filter (where latency_p50_ms is not null), 0))::int as p50,
          round(sum(latency_p95_ms::numeric * total) filter (where latency_p95_ms is not null)
            / nullif(sum(total) filter (where latency_p95_ms is not null), 0))::int as p95
        from check_rollups_hourly
        where monitor_id = ${monitorId} and bucket >= ${range.from} and bucket < ${range.to}`,
    );
    return toStats(row);
  }

  async prepare(today: Date, daysAhead: number): Promise<string[]> {
    const rows = await this.db.query(
      'partitions.ensure',
      (sql) => sql<{ name: string }[]>`
        select uw_ensure_partitions(${isoDay(today)}::date, ${daysAhead}) as name`,
    );
    return rows.map((row) => row.name);
  }

  rollupDay(day: Date): Promise<number> {
    const from = startOfUtcDay(day);
    const to = addDays(from, 1);
    return this.db.transaction('partitions.rollup-day', async (tx) => {
      await tx.query(
        'ensure-month',
        (sql) => sql`select uw_ensure_rollup_partition(${isoDay(day)}::date)`,
      );
      const result = await tx.query(
        'upsert',
        (sql) => sql`
          insert into check_rollups_hourly
            (monitor_id, bucket, total, up, slow, fail, latency_p50_ms, latency_p95_ms)
          select monitor_id,
            date_trunc('hour', checked_at at time zone 'UTC') at time zone 'UTC',
            count(*), count(*) filter (where outcome = 'up'), count(*) filter (where outcome = 'slow'),
            count(*) filter (where outcome = 'fail'),
            round(percentile_cont(0.5) within group (order by latency_ms)),
            round(percentile_cont(0.95) within group (order by latency_ms))
          from check_results
          where checked_at >= ${from} and checked_at < ${to}
          group by 1, 2
          on conflict (monitor_id, bucket) do update set
            total = excluded.total, up = excluded.up, slow = excluded.slow, fail = excluded.fail,
            latency_p50_ms = excluded.latency_p50_ms, latency_p95_ms = excluded.latency_p95_ms`,
      );
      return result.count;
    });
  }

  async rawDaysBefore(cutoff: Date): Promise<Date[]> {
    const rows = await this.db.query(
      'partitions.raw-days',
      (sql) => sql<{ day: Date }[]>`
        select day from uw_raw_partition_days() as day where day < ${isoDay(cutoff)}::date`,
    );
    return rows.map((row) => row.day);
  }

  async dropDay(day: Date): Promise<void> {
    await this.db.query(
      'partitions.drop-day',
      (sql) => sql`select uw_drop_raw_partition(${isoDay(day)}::date)`,
    );
  }
}

export function createPgTimeSeries(db: Database): {
  checks: ChecksRepository;
  maintenance: TimeSeriesMaintenance;
} {
  const store = new PgTimeSeries(db);
  return { checks: store, maintenance: store };
}
