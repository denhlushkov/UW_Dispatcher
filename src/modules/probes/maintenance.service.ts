import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import { addDays, startOfUtcDay } from '../../shared/time.js';
import { RAW_RETENTION_DAYS } from './checks.service.js';
import type { TimeSeriesMaintenance } from './ports.js';

const DAYS_AHEAD = 7;

/**
 * SC-09, daily: partitions ahead, rollups, retention. The rule "drop a day only after it is
 * rolled up" lives here, in the service, not in SQL: each day is rolled up right before its
 * drop, so a maintenance run that was skipped for a week still loses nothing.
 */
export class MaintenanceService {
  constructor(
    private readonly store: TimeSeriesMaintenance,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** Cheap and idempotent: also called at worker start, before the first check is stored. */
  async prepare(): Promise<void> {
    const created = await this.store.prepare(startOfUtcDay(this.clock.now()), DAYS_AHEAD);
    if (created.length > 0) this.logger.info({ created }, 'time-series partitions created');
  }

  async run(): Promise<void> {
    await this.prepare();
    const today = startOfUtcDay(this.clock.now());
    const yesterday = addDays(today, -1);
    const buckets = await this.store.rollupDay(yesterday);
    const cutoff = addDays(today, -RAW_RETENTION_DAYS);
    const dropped: string[] = [];
    for (const day of await this.store.rawDaysBefore(cutoff)) {
      await this.store.rollupDay(day);
      await this.store.dropDay(day);
      dropped.push(day.toISOString().slice(0, 10));
    }
    this.logger.info(
      { rolledUpDay: yesterday.toISOString().slice(0, 10), buckets, dropped },
      'time-series maintenance done',
    );
  }
}
