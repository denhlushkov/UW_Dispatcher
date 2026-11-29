import type { MonitorChanged, MonitorId } from '../catalog/index.js';
import type { Logger } from '../../platform/logger.js';
import type { Scheduler } from '../../platform/queue/scheduler.js';
import { forEachLimited } from '../../shared/concurrency.js';
import type { MonitorSource } from './ports.js';

export const PROBE_QUEUE = 'probes';
export const CHECK_JOB = 'check';
const RECONCILE_PARALLELISM = 50;

/** Deterministic id: re-upserting never duplicates a monitor's schedule (adr/0002). */
function scheduleIdOf(monitorId: MonitorId): string {
  return `monitor:${monitorId}`;
}

/**
 * Keeps the probe schedule in line with catalog. Two paths, as spec §3.5 requires for the
 * PostgreSQL <-> Redis dual write: a fast one on every change, and a periodic full
 * reconciliation that repairs whatever the fast path missed (PostgreSQL is the truth).
 */
export class ProbeScheduleService {
  constructor(
    private readonly scheduler: Scheduler,
    private readonly monitors: MonitorSource,
    private readonly logger: Logger,
  ) {}

  async onMonitorChanged(event: MonitorChanged): Promise<void> {
    const id = scheduleIdOf(event.monitorId);
    if (event.status === 'active') {
      await this.scheduler.upsertSchedule(PROBE_QUEUE, id, event.intervalSeconds * 1000, {
        name: CHECK_JOB,
        data: { monitorId: event.monitorId },
      });
      this.logger.debug(
        { monitorId: event.monitorId, everyS: event.intervalSeconds },
        'probe scheduled',
      );
    } else {
      await this.scheduler.removeSchedule(PROBE_QUEUE, id);
      this.logger.debug({ monitorId: event.monitorId }, 'probe unscheduled');
    }
  }

  async reconcile(): Promise<{ upserted: number; removed: number }> {
    const desired = new Map(
      (await this.monitors.listSchedulable()).map((m) => [scheduleIdOf(m.id), m] as const),
    );
    const actual = new Map(
      (await this.scheduler.listSchedules(PROBE_QUEUE)).map((s) => [s.id, s.everyMs]),
    );
    const missing = [...desired].filter(([id, m]) => actual.get(id) !== m.intervalSeconds * 1000);
    const extra = [...actual.keys()].filter((id) => !desired.has(id));
    // After a Redis loss every monitor is missing: one awaited round trip each would take
    // N x RTT (10 000 monitors ~ 10 s); bounded parallelism keeps it to N / 50 x RTT.
    await forEachLimited(missing, RECONCILE_PARALLELISM, ([, monitor]) =>
      this.onMonitorChanged({
        monitorId: monitor.id,
        intervalSeconds: monitor.intervalSeconds,
        status: 'active',
      }),
    );
    await forEachLimited(extra, RECONCILE_PARALLELISM, (id) =>
      this.scheduler.removeSchedule(PROBE_QUEUE, id),
    );
    const result = { upserted: missing.length, removed: extra.length };
    if (missing.length + extra.length > 0) this.logger.info(result, 'probe schedule reconciled');
    return result;
  }
}
