import type { Monitor, MonitorId } from '../catalog/index.js';
import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import { ConflictError, ValidationError } from '../../shared/errors.js';
import { addDays, addMs } from '../../shared/time.js';
import type { CheckResult } from './domain/check-result.js';
import { classify } from './domain/classify.js';
import { uptimePercent, type CheckStats } from './domain/stats.js';
import type { ProbeExecutor } from './http-probe.js';
import type { CheckResultHandler, ChecksRepository, MonitorSource } from './ports.js';

/** Raw results are kept this long (NFR-04); older periods are answered from rollups. */
export const RAW_RETENTION_DAYS = 30;
const MAX_STATS_DAYS = 366;

/**
 * Ranges are half-open, [from, to). The default end must include a check stamped this very
 * millisecond, so it is just after now (a frozen-clock test caught the off-by-one).
 */
function untilNow(now: Date): Date {
  return addMs(now, 1);
}

export interface PeriodStats extends CheckStats {
  from: Date;
  to: Date;
  uptimePercent: number | null;
  source: 'raw' | 'rollup';
}

/** Runs checks (FR-03, SC-03) and answers history and metrics (FR-11, SC-08). */
export class ChecksService {
  constructor(
    private readonly monitors: MonitorSource,
    private readonly checks: ChecksRepository,
    private readonly probe: ProbeExecutor,
    private readonly onResult: CheckResultHandler,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {}

  /** A scheduled tick. A paused or deleted monitor is skipped: its schedule is merely stale. */
  async runScheduled(monitorId: MonitorId): Promise<CheckResult | null> {
    const monitor = await this.monitors.findActive(monitorId);
    if (!monitor || monitor.paused) {
      this.logger.info({ monitorId }, 'skipping check of an inactive monitor');
      return null;
    }
    return this.execute(monitor);
  }

  /** "Check now" by the owner. */
  async runNow(monitorId: MonitorId): Promise<CheckResult> {
    const monitor = await this.monitors.requireOwned(monitorId);
    if (monitor.paused) throw new ConflictError('monitor is paused; resume it to run checks');
    return this.execute(monitor);
  }

  async history(
    monitorId: MonitorId,
    query: { from?: Date; to?: Date; limit: number },
  ): Promise<CheckResult[]> {
    await this.monitors.requireOwned(monitorId);
    const to = query.to ?? untilNow(this.clock.now());
    const from = query.from ?? addDays(to, -1);
    if (from >= to)
      throw new ValidationError('invalid period', [{ path: 'from', message: 'must be before to' }]);
    return this.checks.history(monitorId, { from, to }, query.limit);
  }

  async stats(monitorId: MonitorId, query: { from?: Date; to?: Date }): Promise<PeriodStats> {
    await this.monitors.requireOwned(monitorId);
    const now = this.clock.now();
    const to = query.to ?? untilNow(now);
    const from = query.from ?? addDays(to, -1);
    if (from >= to)
      throw new ValidationError('invalid period', [{ path: 'from', message: 'must be before to' }]);
    if (to.getTime() - from.getTime() > MAX_STATS_DAYS * 86_400_000) {
      throw new ValidationError('period too long', [
        { path: 'from', message: `period must not exceed ${MAX_STATS_DAYS} days` },
      ]);
    }
    // Inside raw retention -> exact numbers from raw results; otherwise hourly rollups.
    const raw = from >= addDays(now, -RAW_RETENTION_DAYS);
    const stats = raw
      ? await this.checks.stats(monitorId, { from, to })
      : await this.checks.rollupStats(monitorId, { from, to });
    return {
      ...stats,
      from,
      to,
      uptimePercent: uptimePercent(stats),
      source: raw ? 'raw' : 'rollup',
    };
  }

  private async execute(monitor: Monitor): Promise<CheckResult> {
    const checkedAt = this.clock.now();
    const observation = await this.probe(monitor.target);
    const { outcome, errorCode } = classify(observation, monitor.target, monitor.policy);
    const result: CheckResult = {
      monitorId: monitor.id,
      checkedAt,
      outcome,
      latencyMs: observation.kind === 'response' ? observation.latencyMs : null,
      httpStatus: observation.kind === 'response' ? observation.status : null,
      errorCode,
    };
    await this.checks.insert(result);
    this.logger.info(
      {
        monitorId: monitor.id,
        outcome,
        latencyMs: observation.latencyMs,
        httpStatus: result.httpStatus,
        errorCode,
      },
      'check completed',
    );
    await this.onResult(result, monitor);
    return result;
  }
}
