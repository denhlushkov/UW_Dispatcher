import { describe, expect, it } from 'vitest';

import type { Monitor, MonitorId, UserId } from '../catalog/index.js';
import { createLogger } from '../../platform/logger.js';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors.js';
import { addDays, startOfUtcDay } from '../../shared/time.js';
import { ChecksService } from './checks.service.js';
import type { CheckResult } from './domain/check-result.js';
import type { ProbeObservation } from './domain/classify.js';
import { MaintenanceService } from './maintenance.service.js';
import { createMemoryTimeSeries } from './memory.js';
import type { MonitorSource, TimeSeriesMaintenance } from './ports.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const now = new Date('2026-11-29T12:00:00Z');
const clock = { now: () => now };

function monitor(overrides: Partial<Monitor> = {}): Monitor {
  return {
    id: 'm-1' as MonitorId,
    ownerId: 'u-1' as UserId,
    name: 'api',
    target: {
      url: 'https://api.example.com',
      method: 'GET',
      expectedStatus: [200],
      timeoutMs: 1000,
    },
    intervalSeconds: 60,
    policy: { degradedLatencyMs: 300, failureThreshold: 3, recoveryThreshold: 2 },
    paused: false,
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...overrides,
  };
}

function source(found: Monitor | null): MonitorSource {
  return {
    findActive: () => Promise.resolve(found),
    requireOwned: () =>
      found ? Promise.resolve(found) : Promise.reject(new NotFoundError('monitor')),
    listSchedulable: () => Promise.resolve([]),
  };
}

interface Checks {
  service: ChecksService;
  series: ReturnType<typeof createMemoryTimeSeries>;
  handled: CheckResult[];
}

function checks(
  found: Monitor | null,
  observation: ProbeObservation = { kind: 'response', status: 200, latencyMs: 50 },
): Checks {
  const series = createMemoryTimeSeries();
  const handled: CheckResult[] = [];
  const service = new ChecksService(
    source(found),
    series.checks,
    () => Promise.resolve(observation),
    (result) => {
      handled.push(result);
      return Promise.resolve();
    },
    clock,
    logger,
  );
  return { service, series, handled };
}

describe('ChecksService', () => {
  it('runs a check: classifies, stores, hands it to the incident engine', async () => {
    const { service, series, handled } = checks(monitor(), {
      kind: 'response',
      status: 200,
      latencyMs: 400,
    });
    const result = await service.runNow('m-1' as MonitorId);
    expect(result).toMatchObject({
      outcome: 'slow',
      latencyMs: 400,
      httpStatus: 200,
      errorCode: null,
      checkedAt: now,
    });
    expect(handled).toEqual([result]);
    expect(
      await series.checks.history(
        'm-1' as MonitorId,
        { from: addDays(now, -1), to: addDays(now, 1) },
        10,
      ),
    ).toEqual([result]);
  });

  it('a network error stores no latency and no status', async () => {
    const { service } = checks(monitor(), { kind: 'error', errorCode: 'TIMEOUT', latencyMs: 1000 });
    expect(await service.runNow('m-1' as MonitorId)).toMatchObject({
      outcome: 'fail',
      latencyMs: null,
      httpStatus: null,
      errorCode: 'TIMEOUT',
    });
  });

  it('scheduled ticks skip paused and missing monitors; a manual check of a paused one is 409', async () => {
    expect(
      await checks(monitor({ paused: true })).service.runScheduled('m-1' as MonitorId),
    ).toBeNull();
    expect(await checks(null).service.runScheduled('m-1' as MonitorId)).toBeNull();
    await expect(
      checks(monitor({ paused: true })).service.runNow('m-1' as MonitorId),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(await checks(monitor()).service.runScheduled('m-1' as MonitorId)).not.toBeNull();
  });

  it('history and stats default to the last 24 h and reject from >= to', async () => {
    const { service } = checks(monitor());
    await service.runNow('m-1' as MonitorId);
    expect(await service.history('m-1' as MonitorId, { limit: 10 })).toHaveLength(1);
    await expect(
      service.history('m-1' as MonitorId, { from: now, to: now, limit: 10 }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      service.stats('m-1' as MonitorId, { from: now, to: addDays(now, -1) }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await service.stats('m-1' as MonitorId, {})).toMatchObject({
      total: 1,
      up: 1,
      uptimePercent: 100,
      source: 'raw',
    });
  });

  it('stats beyond raw retention come from rollups; more than 366 days is rejected', async () => {
    const { service } = checks(monitor());
    expect(await service.stats('m-1' as MonitorId, { from: addDays(now, -31) })).toMatchObject({
      source: 'rollup',
      total: 0,
      uptimePercent: null,
    });
    expect((await service.stats('m-1' as MonitorId, { from: addDays(now, -30) })).source).toBe(
      'raw',
    );
    await expect(
      service.stats('m-1' as MonitorId, { from: addDays(now, -367) }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('MaintenanceService (SC-09)', () => {
  function recorder(rawDays: Date[]): TimeSeriesMaintenance & { calls: string[] } {
    const calls: string[] = [];
    const day = (d: Date): string => d.toISOString().slice(0, 10);
    return {
      calls,
      prepare: (today, ahead) => {
        calls.push(`prepare ${day(today)} +${String(ahead)}`);
        return Promise.resolve(['check_results_x']);
      },
      rollupDay: (d) => {
        calls.push(`rollup ${day(d)}`);
        return Promise.resolve(24);
      },
      rawDaysBefore: (cutoff) => {
        calls.push(`raw-before ${day(cutoff)}`);
        return Promise.resolve(rawDays);
      },
      dropDay: (d) => {
        calls.push(`drop ${day(d)}`);
        return Promise.resolve();
      },
    };
  }

  it('prepares 7 days ahead, rolls up yesterday, and drops each old day only right after rolling it up', async () => {
    const today = startOfUtcDay(now);
    const old = [addDays(today, -32), addDays(today, -31)];
    const store = recorder(old);
    await new MaintenanceService(store, clock, logger).run();
    expect(store.calls).toEqual([
      'prepare 2026-11-29 +7',
      'rollup 2026-11-28',
      'raw-before 2026-10-30',
      'rollup 2026-10-28',
      'drop 2026-10-28',
      'rollup 2026-10-29',
      'drop 2026-10-29',
    ]);
  });
});
