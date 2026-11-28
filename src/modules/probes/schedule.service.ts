import type { MonitorChanged, MonitorId } from '../catalog/index.js';
import type { Logger } from '../../platform/logger.js';
import type { Scheduler } from '../../platform/queue/scheduler.js';
import type { MonitorSource } from './ports.js';

export const PROBE_QUEUE = 'probes';
export const CHECK_JOB = 'check';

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
    let upserted = 0;
    let removed = 0;
    for (const [id, monitor] of desired) {
      if (actual.get(id) === monitor.intervalSeconds * 1000) continue;
      await this.onMonitorChanged({
        monitorId: monitor.id,
        intervalSeconds: monitor.intervalSeconds,
        status: 'active',
      });
      upserted += 1;
    }
    for (const id of actual.keys()) {
      if (desired.has(id)) continue;
      await this.scheduler.removeSchedule(PROBE_QUEUE, id);
      removed += 1;
    }
    if (upserted + removed > 0)
      this.logger.info({ upserted, removed }, 'probe schedule reconciled');
    return { upserted, removed };
  }
}
