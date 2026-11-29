import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';

import type { ChannelId, MonitorId } from '../../src/modules/catalog/index.js';
import { evaluate, type IncidentEventId } from '../../src/modules/incident-engine/index.js';
import type { CheckResult } from '../../src/modules/probes/index.js';
import { ConflictError, NotFoundError } from '../../src/shared/errors.js';
import { addDays, startOfUtcDay } from '../../src/shared/time.js';
import {
  createChannel,
  createMonitor,
  createUser,
  defined,
  memoryAdapters,
  postgresAdapters,
  settings,
  type Adapters,
} from '../support/adapters.js';

/**
 * One contract, two implementations. The Lab 2 API tests run on the in-memory adapters only,
 * so a divergence between the prototype and PostgreSQL would stay green there; here every
 * storage port is held to the same expectations on both.
 */
const implementations: [string, () => Promise<Adapters>][] = [
  ['memory', () => Promise.resolve(memoryAdapters())],
  ['postgres', () => postgresAdapters(inject('databaseUrl'))],
];

const policy = { failureThreshold: 2, recoveryThreshold: 1 };

describe.each(implementations)('storage contract: %s', (_name, create) => {
  let a: Adapters;

  beforeEach(async () => {
    a = await create();
  });

  afterEach(async () => {
    await a.close();
  });

  // ---------------------------------------------------------------- catalog

  describe('catalog', () => {
    it('rejects a duplicate email, case-insensitively', async () => {
      await createUser(a, 'ops@example.com');
      await expect(createUser(a, 'ops@example.com')).rejects.toBeInstanceOf(ConflictError);
      await expect(createUser(a, 'OPS@example.com')).rejects.toBeInstanceOf(ConflictError);
    });

    it('subscribes only to own live channels (composite FK)', async () => {
      const [alice, bob] = [await createUser(a), await createUser(a)];
      const own = await createChannel(a, alice.id);
      const foreign = await createChannel(a, bob.id);
      const monitor = await createMonitor(a, alice.id, [own.id]);
      expect(await a.catalog.monitors.listSubscriptions(monitor.id)).toEqual([
        { monitorId: monitor.id, channelId: own.id, minSeverity: 'degraded' },
      ]);
      await expect(createMonitor(a, alice.id, [foreign.id])).rejects.toBeInstanceOf(NotFoundError);

      await a.catalog.channels.softDelete(alice.id, own.id);
      expect(await a.catalog.monitors.listSubscriptions(monitor.id)).toEqual([]);
      await expect(
        a.catalog.monitors.replaceSubscriptions(alice.id, monitor.id, [
          { channelId: own.id, minSeverity: 'down' },
        ]),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('a failed create leaves nothing behind (one transaction)', async () => {
      const alice = await createUser(a);
      const bob = await createUser(a);
      const foreign = await createChannel(a, bob.id);
      await expect(createMonitor(a, alice.id, [foreign.id])).rejects.toBeInstanceOf(NotFoundError);
      expect(await a.catalog.monitors.listByOwner(alice.id)).toEqual([]);
    });

    it('names are unique among live monitors of one owner only', async () => {
      const [alice, bob] = [await createUser(a), await createUser(a)];
      const first = await a.catalog.monitors.create(alice.id, settings({ name: 'api' }), []);
      await expect(
        a.catalog.monitors.create(alice.id, settings({ name: 'api' }), []),
      ).rejects.toBeInstanceOf(ConflictError);
      await a.catalog.monitors.create(bob.id, settings({ name: 'api' }), []);
      await a.catalog.monitors.softDelete(alice.id, first.id);
      await a.catalog.monitors.create(alice.id, settings({ name: 'api' }), []);
    });

    it('update is a compare-and-set on version; a foreign monitor is not found', async () => {
      const [alice, bob] = [await createUser(a), await createUser(a)];
      const monitor = await createMonitor(a, alice.id);
      await expect(
        a.catalog.monitors.update(alice.id, monitor.id, 5, settings()),
      ).rejects.toBeInstanceOf(ConflictError);
      const updated = await a.catalog.monitors.update(
        alice.id,
        monitor.id,
        1,
        settings({ intervalSeconds: 120 }),
      );
      expect(updated).toMatchObject({ version: 2, intervalSeconds: 120 });
      expect(await a.catalog.monitors.update(bob.id, monitor.id, 2, settings())).toBeNull();
    });

    it('pause is idempotent and bumps the version only on change', async () => {
      const alice = await createUser(a);
      const monitor = await createMonitor(a, alice.id);
      expect(await a.catalog.monitors.setPaused(alice.id, monitor.id, true)).toMatchObject({
        changed: true,
        monitor: { version: 2 },
      });
      expect(await a.catalog.monitors.setPaused(alice.id, monitor.id, true)).toMatchObject({
        changed: false,
        monitor: { version: 2 },
      });
      expect(await a.catalog.monitors.listSchedulable()).toEqual([]);
    });

    it('soft delete hides the monitor from the owner but keeps it for history', async () => {
      const alice = await createUser(a);
      const monitor = await createMonitor(a, alice.id);
      await a.catalog.monitors.softDelete(alice.id, monitor.id);
      expect(await a.catalog.monitors.getOwned(alice.id, monitor.id)).toBeNull();
      expect(await a.catalog.monitors.findActive(monitor.id)).toBeNull();
      const [kept] = await a.catalog.monitors.getMany([monitor.id]);
      expect(kept?.deletedAt).toBeInstanceOf(Date);
    });
  });

  // ---------------------------------------------------------------- incident-engine

  describe('incident-engine', () => {
    async function monitorId(): Promise<MonitorId> {
      const user = await createUser(a);
      return (await createMonitor(a, user.id)).id;
    }

    function apply(
      id: MonitorId,
      outcome: CheckResult['outcome'],
      at: Date,
    ): ReturnType<Adapters['incidents']['applyCheck']> {
      return a.incidents.applyCheck(
        {
          monitorId: id,
          checkedAt: at,
          cause: outcome === 'fail' ? 'TIMEOUT' : null,
          bpId: 'bp-test',
        },
        (h, i) => evaluate(h, i, outcome, policy),
      );
    }

    it('opens, escalates and resolves one incident with one event each', async () => {
      const id = await monitorId();
      const t = Date.now();
      const kinds: (string | undefined)[] = [];
      for (const [i, outcome] of (['fail', 'fail', 'fail', 'up'] as const).entries()) {
        kinds.push((await apply(id, outcome, new Date(t + i * 1000)))?.event?.kind);
      }
      expect(kinds).toEqual(['opened', 'escalated', undefined, 'resolved']);
      const [incident] = await a.incidents.list({ monitorIds: [id], limit: 10 });
      expect(incident).toMatchObject({ status: 'resolved', severity: 'down', cause: 'TIMEOUT' });
      const events = await a.incidents.eventsOf([defined(incident, 'incident').id]);
      expect(events.map((e) => [e.kind, e.severity, e.bpId])).toEqual([
        ['opened', 'degraded', 'bp-test'],
        ['escalated', 'down', 'bp-test'],
        ['resolved', 'down', 'bp-test'],
      ]);
    });

    it('ignores a result that is not newer than the last one (duplicate job, out of order)', async () => {
      const id = await monitorId();
      const at = new Date();
      expect(await apply(id, 'fail', at)).not.toBeNull();
      expect(await apply(id, 'fail', at)).toBeNull();
      expect(await apply(id, 'fail', new Date(at.getTime() - 1))).toBeNull();
      const [health] = await a.incidents.healthOf([id]);
      expect(health).toMatchObject({ state: 'DEGRADED', consecutiveFailures: 1 });
    });

    it('concurrent checks of one monitor open exactly one incident (FOR UPDATE)', async () => {
      const id = await monitorId();
      const t = Date.now();
      await Promise.all(Array.from({ length: 12 }, (_, i) => apply(id, 'fail', new Date(t + i))));
      const incidents = await a.incidents.list({ monitorIds: [id], limit: 10 });
      expect(incidents).toHaveLength(1);
      const events = await a.incidents.eventsOf([defined(incidents[0], 'incident').id]);
      expect(events.filter((e) => e.kind === 'opened')).toHaveLength(1);
    });

    it('closing on pause resolves the incident, resets health and is idempotent', async () => {
      const id = await monitorId();
      await apply(id, 'fail', new Date());
      const closed = await a.incidents.closeOpen({
        monitorId: id,
        cause: 'monitor_paused',
        at: new Date(),
        bpId: null,
      });
      expect(closed).toMatchObject({ kind: 'resolved', severity: 'degraded' });
      expect(
        await a.incidents.closeOpen({
          monitorId: id,
          cause: 'monitor_paused',
          at: new Date(),
          bpId: null,
        }),
      ).toBeNull();
      const [health] = await a.incidents.healthOf([id]);
      expect(health).toMatchObject({ state: 'UNKNOWN', consecutiveFailures: 0 });
      expect(await a.incidents.monitorsWithOpenIncidents()).toEqual([]);
    });

    it('outbox: pending until dispatched; acknowledge keeps the first timestamp', async () => {
      const id = await monitorId();
      const applied = await apply(id, 'fail', new Date());
      const pending = await a.incidents.pendingEvents(10);
      expect(pending.map((p) => [p.event.id, p.acknowledged])).toEqual([
        [applied?.event?.id, false],
      ]);

      const incidentId = defined(applied?.incident, 'incident').id;
      const user = (await a.catalog.users.findIdByApiKeyHash('none')) ?? (await createUser(a)).id;
      const first = await a.incidents.acknowledge(
        incidentId,
        user,
        new Date('2026-01-01T00:00:00Z'),
      );
      const second = await a.incidents.acknowledge(
        incidentId,
        user,
        new Date('2026-02-01T00:00:00Z'),
      );
      expect(second?.acknowledgedAt).toEqual(first?.acknowledgedAt);
      expect((await a.incidents.pendingEvents(10))[0]?.acknowledged).toBe(true);

      await a.incidents.markDispatched([defined(applied?.event, 'event').id], new Date());
      expect(await a.incidents.pendingEvents(10)).toEqual([]);
    });
  });

  // ---------------------------------------------------------------- notifications

  describe('notifications', () => {
    async function eventAndChannel(): Promise<{ eventId: IncidentEventId; channelId: ChannelId }> {
      const user = await createUser(a);
      const channel = await createChannel(a, user.id);
      const monitor = await createMonitor(a, user.id, [channel.id]);
      const applied = await a.incidents.applyCheck(
        { monitorId: monitor.id, checkedAt: new Date(), cause: 'TIMEOUT', bpId: null },
        (h, i) => evaluate(h, i, 'fail', policy),
      );
      return { eventId: defined(applied?.event, 'event').id, channelId: channel.id };
    }

    it('fan-out is idempotent on the idempotency key', async () => {
      const { eventId, channelId } = await eventAndChannel();
      const row = { incidentEventId: eventId, channelId };
      expect(await a.deliveries.createMany([row], new Date())).toBe(1);
      expect(await a.deliveries.createMany([row, row], new Date())).toBe(0);
      const [delivery] = await a.deliveries.forEvents([eventId]);
      expect(delivery).toMatchObject({
        status: 'pending',
        attempts: 0,
        idempotencyKey: `${eventId}:${channelId}`,
      });
    });

    it('claims only due deliveries, leases them, and gives an expired lease to the next claim', async () => {
      const { eventId, channelId } = await eventAndChannel();
      const now = new Date();
      await a.deliveries.createMany([{ incidentEventId: eventId, channelId }], now);
      expect(await a.deliveries.claimDue(new Date(now.getTime() - 1000), 10, 60_000)).toEqual([]);
      const [claimed] = await a.deliveries.claimDue(now, 10, 60_000);
      expect(claimed).toMatchObject({ status: 'in_flight', attempts: 1 });
      expect(await a.deliveries.claimDue(now, 10, 60_000)).toEqual([]); // leased
      const [again] = await a.deliveries.claimDue(new Date(now.getTime() + 61_000), 10, 60_000);
      expect(again).toMatchObject({ id: claimed?.id, attempts: 2 }); // lease expired: at-least-once
    });

    it('concurrent claims never get the same delivery (SKIP LOCKED)', async () => {
      const rows = [];
      for (let i = 0; i < 6; i += 1) {
        const { eventId, channelId } = await eventAndChannel();
        rows.push({ incidentEventId: eventId, channelId });
      }
      await a.deliveries.createMany(rows, new Date());
      const claims = await Promise.all(
        [1, 2, 3].map(() => a.deliveries.claimDue(new Date(), 4, 60_000)),
      );
      const ids = claims.flat().map((d) => d.id);
      expect(ids).toHaveLength(6);
      expect(new Set(ids).size).toBe(6);
    });

    it('journals attempts with monotonic numbers across a manual retry of a dead delivery', async () => {
      const { eventId, channelId } = await eventAndChannel();
      await a.deliveries.createMany([{ incidentEventId: eventId, channelId }], new Date());
      const attempt = {
        startedAt: new Date(),
        durationMs: 5,
        outcome: 'fatal' as const,
        responseStatus: 404,
        error: 'HTTP 404',
      };
      const [first] = await a.deliveries.claimDue(new Date(), 1, 60_000);
      const id = defined(first, 'claimed delivery').id;
      expect(await a.deliveries.retryDead(id, new Date())).toBeNull(); // not dead yet
      await a.deliveries.recordAttempts(
        [{ deliveryId: id, attempt, decision: { status: 'dead' } }],
        new Date(),
      );
      expect(await a.deliveries.get(id)).toMatchObject({
        status: 'dead',
        lastError: 'HTTP 404',
        nextAttemptAt: null,
      });

      expect(await a.deliveries.retryDead(id, new Date())).toMatchObject({
        status: 'pending',
        attempts: 0,
      });
      await a.deliveries.claimDue(new Date(), 1, 60_000);
      await a.deliveries.recordAttempts(
        [
          {
            deliveryId: id,
            attempt: { ...attempt, outcome: 'success', responseStatus: 204, error: null },
            decision: { status: 'delivered' },
          },
        ],
        new Date(),
      );
      expect((await a.deliveries.attemptsOf([id])).map((x) => [x.attemptNo, x.outcome])).toEqual([
        [1, 'fatal'],
        [2, 'success'],
      ]);
      expect(await a.deliveries.get(id)).toMatchObject({
        status: 'delivered',
        attempts: 1,
        lastError: null,
      });
    });

    it('a retry is scheduled after the decided delay', async () => {
      const { eventId, channelId } = await eventAndChannel();
      await a.deliveries.createMany([{ incidentEventId: eventId, channelId }], new Date());
      const now = new Date();
      const [claimed] = await a.deliveries.claimDue(now, 1, 60_000);
      const attempt = {
        startedAt: now,
        durationMs: 1,
        outcome: 'retryable' as const,
        responseStatus: 503,
        error: 'HTTP 503',
      };
      await a.deliveries.recordAttempts(
        [
          {
            deliveryId: defined(claimed, 'claimed delivery').id,
            attempt,
            decision: { status: 'retry_scheduled', delayMs: 5000 },
          },
        ],
        now,
      );
      expect(await a.deliveries.claimDue(new Date(now.getTime() + 4000), 1, 60_000)).toEqual([]);
      expect(await a.deliveries.claimDue(new Date(now.getTime() + 5000), 1, 60_000)).toHaveLength(
        1,
      );
    });
  });

  // ---------------------------------------------------------------- platform: idempotency

  describe('idempotency store', () => {
    it('claim -> in progress -> completed replay; another body is a mismatch', async () => {
      const owner = (await createUser(a)).id;
      const now = new Date();
      expect(await a.idempotency.claim(owner, 'k', 'h1', now)).toEqual({ state: 'claimed' });
      expect(await a.idempotency.claim(owner, 'k', 'h1', now)).toEqual({ state: 'in_progress' });
      await a.idempotency.complete(owner, 'k', 201, { id: 'x' });
      expect(await a.idempotency.claim(owner, 'k', 'h1', now)).toEqual({
        state: 'completed',
        statusCode: 201,
        body: { id: 'x' },
      });
      expect(await a.idempotency.claim(owner, 'k', 'h2', now)).toEqual({ state: 'mismatch' });
    });

    it('a released or stale in-progress key can be claimed again; keys are per owner', async () => {
      const [alice, bob] = [(await createUser(a)).id, (await createUser(a)).id];
      const now = new Date();
      await a.idempotency.claim(alice, 'k', 'h', now);
      expect(await a.idempotency.claim(bob, 'k', 'other', now)).toEqual({ state: 'claimed' });
      expect(await a.idempotency.claim(alice, 'k', 'h', new Date(now.getTime() + 61_000))).toEqual({
        state: 'claimed',
      });
      await a.idempotency.release(alice, 'k');
      expect(await a.idempotency.claim(alice, 'k', 'h', now)).toEqual({ state: 'claimed' });
    });
  });

  // ---------------------------------------------------------------- probes: time series

  describe('time series', () => {
    it('history is newest first within [from, to); stats match the same numbers', async () => {
      const user = await createUser(a);
      const monitor = await createMonitor(a, user.id);
      const base = Date.now() - 60_000;
      const latencies = [100, 200, 300, 400, null];
      for (const [i, latencyMs] of latencies.entries()) {
        await a.timeSeries.checks.insert({
          monitorId: monitor.id,
          checkedAt: new Date(base + i * 1000),
          outcome: latencyMs === null ? 'fail' : latencyMs > 250 ? 'slow' : 'up',
          latencyMs,
          httpStatus: latencyMs === null ? null : 200,
          errorCode: latencyMs === null ? 'TIMEOUT' : null,
        });
      }
      const range = { from: new Date(base), to: new Date(base + 4000) }; // excludes the last one
      expect(
        (await a.timeSeries.checks.history(monitor.id, range, 2)).map((c) => c.latencyMs),
      ).toEqual([400, 300]);
      expect(
        await a.timeSeries.checks.stats(monitor.id, {
          from: new Date(base),
          to: new Date(base + 5000),
        }),
      ).toEqual({
        total: 5,
        up: 2,
        slow: 2,
        fail: 1,
        latencyP50Ms: 250,
        latencyP95Ms: 385,
      });
    });

    it('rolls a day up, then drops its raw data; rollups answer for it afterwards', async () => {
      const user = await createUser(a);
      const monitor = await createMonitor(a, user.id);
      const day = addDays(startOfUtcDay(new Date()), -40);
      await a.timeSeries.maintenance.prepare(day, 0); // a partition for that old day
      for (const minute of [5, 10, 70]) {
        await a.timeSeries.checks.insert({
          monitorId: monitor.id,
          checkedAt: new Date(day.getTime() + minute * 60_000),
          outcome: 'up',
          latencyMs: minute,
          httpStatus: 200,
          errorCode: null,
        });
      }
      expect(await a.timeSeries.maintenance.rollupDay(day)).toBe(2); // hours 00 and 01
      expect(await a.timeSeries.maintenance.rollupDay(day)).toBe(2); // idempotent
      const cutoff = addDays(day, 1);
      expect(
        (await a.timeSeries.maintenance.rawDaysBefore(cutoff)).map((d) => d.toISOString()),
      ).toContain(day.toISOString());
      await a.timeSeries.maintenance.dropDay(day);
      const range = { from: day, to: cutoff };
      expect(await a.timeSeries.checks.history(monitor.id, range, 10)).toEqual([]);
      expect(await a.timeSeries.checks.rollupStats(monitor.id, range)).toMatchObject({
        total: 3,
        up: 3,
      });
    });
  });
});
