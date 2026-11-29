import { describe, expect, it } from 'vitest';

import type { Monitor, MonitorId, UserId } from '../catalog/index.js';
import type { CheckResult } from '../probes/index.js';
import { runInContext } from '../../platform/context.js';
import { createLogger } from '../../platform/logger.js';
import { NotFoundError } from '../../shared/errors.js';
import type { IncidentId } from './domain/health-state.js';
import { IncidentsService } from './incidents.service.js';
import { createMemoryIncidents } from './memory.js';
import type { MonitorAccess } from './ports.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const alice = 'alice' as UserId;
const clock = { now: () => new Date('2026-11-29T12:00:00Z') };

function monitor(id: string, owner: UserId, overrides: Partial<Monitor> = {}): Monitor {
  const at = new Date('2026-11-01T00:00:00Z');
  return {
    id: id as MonitorId,
    ownerId: owner,
    name: id,
    target: { url: 'https://x.example.com', method: 'GET', expectedStatus: [200], timeoutMs: 1000 },
    intervalSeconds: 60,
    policy: { degradedLatencyMs: 300, failureThreshold: 1, recoveryThreshold: 1 },
    paused: false,
    version: 1,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    ...overrides,
  };
}

function access(monitors: Monitor[]): MonitorAccess {
  return {
    requireOwned: (id) => {
      const found = monitors.find(
        (m) => m.id === id && m.ownerId === alice && m.deletedAt === null,
      );
      return found ? Promise.resolve(found) : Promise.reject(new NotFoundError('monitor'));
    },
    list: () =>
      Promise.resolve(monitors.filter((m) => m.ownerId === alice && m.deletedAt === null)),
    getMany: (ids) => Promise.resolve(monitors.filter((m) => ids.includes(m.id))),
  };
}

const asAlice = <T>(fn: () => Promise<T>): Promise<T> =>
  runInContext({ bpId: 'bp-1', kind: 'http', actorId: alice }, fn);

function failure(m: Monitor, at = clock.now()): CheckResult {
  return {
    monitorId: m.id,
    checkedAt: at,
    outcome: 'fail',
    latencyMs: null,
    httpStatus: null,
    errorCode: 'TIMEOUT',
  };
}

describe('IncidentsService', () => {
  it('records the bpId of the business process that caused the event', async () => {
    const mine = monitor('mine', alice);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([mine]), clock, logger);
    await asAlice(() => service.handleCheckResult(failure(mine), mine));
    const [pending] = await service.pendingEvents(10);
    expect(pending?.event).toMatchObject({ kind: 'opened', severity: 'down', bpId: 'bp-1' });
  });

  it('a foreign incident is reported as a missing *incident* (NFR-08)', async () => {
    const theirs = monitor('theirs', 'bob' as UserId);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([theirs]), clock, logger);
    await service.handleCheckResult(failure(theirs), theirs);
    const [incident] = await store.openFor([theirs.id]);
    if (!incident) throw new Error('expected an open incident');
    await expect(asAlice(() => service.get(incident.id))).rejects.toThrow('incident not found');
    await expect(asAlice(() => service.acknowledge(incident.id))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(asAlice(() => service.get('nope' as IncidentId))).rejects.toThrow(
      'incident not found',
    );
  });

  it('pausing or deleting closes the open incident with the reason; active changes do nothing', async () => {
    const mine = monitor('mine', alice);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([mine]), clock, logger);
    await service.handleCheckResult(failure(mine), mine);
    await service.onMonitorChanged({ monitorId: mine.id, intervalSeconds: 60, status: 'active' });
    expect(await store.openFor([mine.id])).toHaveLength(1);
    await service.onMonitorChanged({ monitorId: mine.id, intervalSeconds: 60, status: 'deleted' });
    const [closed] = await store.list({ monitorIds: [mine.id], limit: 1 });
    expect(closed).toMatchObject({ status: 'resolved', cause: 'monitor_deleted' });
  });

  it('closeInactive repairs a missed change for paused and deleted monitors only', async () => {
    const paused = monitor('paused', alice, { paused: true });
    const deleted = monitor('deleted', alice, { deletedAt: new Date() });
    const active = monitor('active', alice);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([paused, deleted, active]), clock, logger);
    for (const m of [paused, deleted, active]) await service.handleCheckResult(failure(m), m);
    expect(await service.closeInactive()).toBe(2);
    expect(
      (await store.openFor([paused.id, deleted.id, active.id])).map((i) => i.monitorId),
    ).toEqual(['active']);
    const causes = (await store.list({ monitorIds: [paused.id, deleted.id], limit: 5 }))
      .map((i) => i.cause)
      .sort();
    expect(causes).toEqual(['monitor_deleted', 'monitor_paused']);
    expect(await service.closeInactive()).toBe(0);
  });

  it('lists only the actor’s incidents, optionally by monitor and status', async () => {
    const mine = monitor('mine', alice);
    const theirs = monitor('theirs', 'bob' as UserId);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([mine, theirs]), clock, logger);
    for (const m of [mine, theirs]) await service.handleCheckResult(failure(m), m);
    expect((await asAlice(() => service.list({ limit: 10 }))).map((i) => i.monitorId)).toEqual([
      'mine',
    ]);
    expect(await asAlice(() => service.list({ status: 'resolved', limit: 10 }))).toEqual([]);
    expect(await asAlice(() => service.list({ monitorId: mine.id, limit: 10 }))).toHaveLength(1);
    await expect(
      asAlice(() => service.list({ monitorId: theirs.id, limit: 10 })),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('a stale result changes nothing', async () => {
    const mine = monitor('mine', alice);
    const store = createMemoryIncidents();
    const service = new IncidentsService(store, access([mine]), clock, logger);
    await service.handleCheckResult(failure(mine), mine);
    await service.handleCheckResult({ ...failure(mine), outcome: 'up', errorCode: null }, mine); // same checkedAt
    expect(await store.openFor([mine.id])).toHaveLength(1);
  });
});
