import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { MonitorsService, type MonitorId } from '../../src/modules/catalog/index.js';
import { PROBE_QUEUE, ProbeScheduleService } from '../../src/modules/probes/index.js';
import { currentContext, runInContext } from '../../src/platform/context.js';
import { createLogger } from '../../src/platform/logger.js';
import { BullMqScheduler } from '../../src/platform/queue/bullmq-scheduler.js';
import { createMonitor, createUser, postgresAdapters, type Adapters } from '../support/adapters.js';
import { eventually } from '../support/http.js';

/**
 * adr/0002 on a real Redis: deterministic schedule ids do not duplicate, every job run gets its
 * own business-process context, and reconciliation repairs the PostgreSQL <-> Redis dual write.
 */
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
let scheduler: BullMqScheduler;
let adapters: Adapters;

beforeAll(async () => {
  scheduler = new BullMqScheduler(
    { url: inject('redisUrl'), prefix: `${inject('queuePrefix')}-sched`, role: 'consumer' },
    logger,
  );
  adapters = await postgresAdapters(inject('databaseUrl'));
});

afterAll(async () => {
  await scheduler.close();
  await adapters.close();
});

describe('BullMQ scheduler', () => {
  it('upserting one schedule id twice keeps one schedule with the latest interval', async () => {
    await scheduler.upsertSchedule('dedupe', 'monitor:x', 60_000, {
      name: 'check',
      data: { monitorId: 'x' },
    });
    await scheduler.upsertSchedule('dedupe', 'monitor:x', 30_000, {
      name: 'check',
      data: { monitorId: 'x' },
    });
    expect(await scheduler.listSchedules('dedupe')).toEqual([{ id: 'monitor:x', everyMs: 30_000 }]);
    await scheduler.removeSchedule('dedupe', 'monitor:x');
    expect(await scheduler.listSchedules('dedupe')).toEqual([]);
  });

  it('each job run has its own bpId in the async context', async () => {
    const seen: { bpId: string; kind: string; job?: string }[] = [];
    scheduler.process('ticks', 1, () => {
      const context = currentContext();
      if (context)
        seen.push({
          bpId: context.bpId,
          kind: context.kind,
          ...(context.job ? { job: context.job } : {}),
        });
      return Promise.resolve();
    });
    await scheduler.upsertSchedule('ticks', 'tick', 200, { name: 'tick', data: {} });
    await eventually(() => seen.length >= 2, 10_000);
    await scheduler.removeSchedule('ticks', 'tick');
    expect(seen[0]).toMatchObject({ kind: 'job', job: 'tick' });
    expect(seen[0]?.bpId).not.toBe(seen[1]?.bpId);
  });
});

describe('probe schedule reconciliation (dual write repair)', () => {
  it('restores a lost schedule, follows interval changes and drops paused monitors', async () => {
    const monitors = new MonitorsService(
      adapters.catalog.monitors,
      () => Promise.resolve(),
      logger,
    );
    const schedule = new ProbeScheduleService(scheduler, monitors, logger);
    const user = await createUser(adapters);
    const ids: MonitorId[] = [];
    for (let i = 0; i < 3; i += 1) ids.push((await createMonitor(adapters, user.id)).id);
    const [first, second] = ids as [MonitorId, MonitorId, MonitorId];

    expect(await schedule.reconcile()).toEqual({ upserted: 3, removed: 0 });
    expect(await schedule.reconcile()).toEqual({ upserted: 0, removed: 0 });

    await scheduler.removeSchedule(PROBE_QUEUE, `monitor:${first}`); // "Redis lost it"
    await runInContext({ bpId: 'test', kind: 'process', actorId: user.id }, () =>
      monitors.pause(second),
    );
    expect(await schedule.reconcile()).toEqual({ upserted: 1, removed: 1 });
    const scheduled = (await scheduler.listSchedules(PROBE_QUEUE)).map((s) => s.id).sort();
    expect(scheduled).toEqual(
      ids
        .filter((id) => id !== second)
        .map((id) => `monitor:${id}`)
        .sort(),
    );
  });
});
