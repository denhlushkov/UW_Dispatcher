import { describe, expect, it } from 'vitest';

import type {
  AlertChannel,
  ChannelId,
  Monitor,
  MonitorId,
  Subscription,
  UserId,
} from '../catalog/index.js';
import type {
  IncidentEvent,
  IncidentEventId,
  IncidentId,
  PendingEvent,
} from '../incident-engine/index.js';
import { runInContext } from '../../platform/context.js';
import { createLogger } from '../../platform/logger.js';
import { ConflictError, NotFoundError } from '../../shared/errors.js';
import { DeliveriesService } from './deliveries.service.js';
import { DispatchService } from './dispatch.service.js';
import type { SendOutcome } from '@uw/delivery-engine';
import { createMemoryDeliveries } from './memory.js';
import type { DeliveryId } from './domain/delivery.js';
import type {
  ChannelDirectory,
  ChannelSender,
  DeliveriesRepository,
  EventSource,
  MonitorDirectory,
} from './ports.js';
import { SenderService } from './sender.service.js';

/**
 * SC-04, SC-05, SC-07 at service level: fan-out rules, the sender's decisions and journal, the
 * user-facing delivery log. Deterministic: a manual clock, scripted senders, fixed "random".
 */
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const owner = 'owner-1' as UserId;
const monitorId = 'm-1' as MonitorId;

function clock(start = new Date('2026-11-29T10:00:00Z')): {
  now: () => Date;
  advance: (ms: number) => void;
} {
  let current = start.getTime();
  return { now: () => new Date(current), advance: (ms) => (current += ms) };
}

function channel(id: string, enabled = true): AlertChannel {
  return {
    id: id as ChannelId,
    ownerId: owner,
    name: id,
    config: {
      kind: 'webhook',
      url: `https://hooks.example.com/${id}`,
      signingSecret: 'x'.repeat(16),
    },
    enabled,
    createdAt: new Date(),
  };
}

function event(
  kind: IncidentEvent['kind'],
  severity: IncidentEvent['severity'],
  id = `${kind}-${severity}`,
): IncidentEvent {
  return {
    id: id as IncidentEventId,
    incidentId: 'i-1' as IncidentId,
    monitorId,
    kind,
    severity,
    occurredAt: new Date('2026-11-29T09:59:00Z'),
    bpId: 'bp',
  };
}

const monitor = {
  id: monitorId,
  name: 'api',
  target: { url: 'https://api.example.com/health' },
} as Monitor;

interface World {
  deliveries: DeliveriesRepository;
  events: EventSource;
  monitors: MonitorDirectory;
  channels: ChannelDirectory;
  dispatched: IncidentEventId[];
}

function world(
  options: {
    pending?: PendingEvent[];
    subscriptions?: Subscription[];
    channels?: AlertChannel[];
  } = {},
): World {
  const deliveries = createMemoryDeliveries();
  const dispatched: IncidentEventId[] = [];
  const events = {
    pendingEvents: (limit: number) =>
      Promise.resolve(
        (options.pending ?? []).filter((p) => !dispatched.includes(p.event.id)).slice(0, limit),
      ),
    markDispatched: (ids: readonly IncidentEventId[]) => {
      dispatched.push(...ids);
      return Promise.resolve();
    },
    getEvents: (ids: readonly IncidentEventId[]) =>
      Promise.resolve(
        (options.pending ?? []).map((p) => p.event).filter((e) => ids.includes(e.id)),
      ),
  };
  const monitors = {
    getMany: () => Promise.resolve([monitor]),
    subscriptionsFor: () => Promise.resolve(options.subscriptions ?? []),
  };
  const channels = {
    getMany: (ids: readonly ChannelId[]) =>
      Promise.resolve((options.channels ?? []).filter((c) => ids.includes(c.id))),
    ownedIds: () => Promise.resolve((options.channels ?? []).map((c) => c.id)),
  };
  return { deliveries, events, monitors, channels, dispatched };
}

describe('DispatchService (SC-04)', () => {
  const subs = (minSeverity: 'degraded' | 'down', id: string): Subscription => ({
    monitorId,
    channelId: id as ChannelId,
    minSeverity,
  });

  it('routes each event to the channels whose minSeverity it meets, once', async () => {
    const w = world({
      pending: [
        { event: event('opened', 'degraded'), acknowledged: false },
        { event: event('escalated', 'down'), acknowledged: false },
      ],
      subscriptions: [subs('degraded', 'all'), subs('down', 'pager')],
      channels: [channel('all'), channel('pager')],
    });
    const c = clock();
    const service = new DispatchService(w.events, w.monitors, w.channels, w.deliveries, c, logger);
    expect(await service.dispatchOutbox()).toEqual({ events: 2, deliveries: 3 });
    const created = await w.deliveries.forEvents([
      'opened-degraded',
      'escalated-down',
    ] as IncidentEventId[]);
    expect(created.map((d) => `${d.incidentEventId}->${d.channelId}`).sort()).toEqual([
      'escalated-down->all',
      'escalated-down->pager',
      'opened-degraded->all',
    ]);
    expect(await service.dispatchOutbox()).toEqual({ events: 0, deliveries: 0 });
  });

  it('drains an incident storm in one tick, batch after batch', async () => {
    const pending = Array.from({ length: 250 }, (_, i) => ({
      event: event('opened', 'down', `storm-${String(i)}`),
      acknowledged: false,
    }));
    const w = world({
      pending,
      subscriptions: [subs('degraded', 'all')],
      channels: [channel('all')],
    });
    const service = new DispatchService(
      w.events,
      w.monitors,
      w.channels,
      w.deliveries,
      clock(),
      logger,
    );
    expect(await service.dispatchOutbox()).toEqual({ events: 250, deliveries: 250 });
    expect(w.dispatched).toHaveLength(250);
  });

  it('a tick stops draining after its time budget; the next tick continues', async () => {
    const pending = Array.from({ length: 250 }, (_, i) => ({
      event: event('opened', 'down', `storm-${String(i)}`),
      acknowledged: false,
    }));
    const w = world({
      pending,
      subscriptions: [subs('degraded', 'all')],
      channels: [channel('all')],
    });
    const c = clock();
    const slowEvents = {
      ...w.events,
      pendingEvents: (limit: number) => {
        c.advance(6_000); // every batch "takes" 6 s: the 10 s budget ends after the second
        return w.events.pendingEvents(limit);
      },
    };
    const service = new DispatchService(
      slowEvents,
      w.monitors,
      w.channels,
      w.deliveries,
      c,
      logger,
    );
    expect(await service.dispatchOutbox()).toEqual({ events: 200, deliveries: 200 });
    expect(await service.dispatchOutbox()).toEqual({ events: 50, deliveries: 50 });
  });

  it('skips escalations of acknowledged incidents and disabled channels', async () => {
    const w = world({
      pending: [
        { event: event('escalated', 'down'), acknowledged: true },
        { event: event('resolved', 'down'), acknowledged: true },
      ],
      subscriptions: [subs('degraded', 'on'), subs('degraded', 'off')],
      channels: [channel('on'), channel('off', false)],
    });
    const service = new DispatchService(
      w.events,
      w.monitors,
      w.channels,
      w.deliveries,
      clock(),
      logger,
    );
    expect(await service.dispatchOutbox()).toEqual({ events: 2, deliveries: 1 });
    expect(w.dispatched).toHaveLength(2); // every event is marked, delivered or not
  });

  it('marks events without subscribers as dispatched', async () => {
    const w = world({ pending: [{ event: event('opened', 'down'), acknowledged: false }] });
    const service = new DispatchService(
      w.events,
      w.monitors,
      w.channels,
      w.deliveries,
      clock(),
      logger,
    );
    expect(await service.dispatchOutbox()).toEqual({ events: 1, deliveries: 0 });
    expect(w.dispatched).toEqual(['opened-down']);
  });
});

describe('SenderService (SC-05)', () => {
  function scripted(...outcomes: SendOutcome[]): ChannelSender & { keys: string[] } {
    const keys: string[] = [];
    return {
      keys,
      send: (_message, _channel, key) => {
        keys.push(key);
        return Promise.resolve(outcomes.shift() ?? { kind: 'success', status: 204, error: null });
      },
    };
  }

  interface Setup {
    service: SenderService;
    c: ReturnType<typeof clock>;
    deliveries: DeliveriesRepository;
    id: DeliveryId;
  }

  async function setup(sender: ChannelSender, channels = [channel('c')]): Promise<Setup> {
    const w = world({
      pending: [{ event: event('opened', 'down'), acknowledged: false }],
      channels,
    });
    const c = clock();
    await w.deliveries.createMany(
      [{ incidentEventId: 'opened-down' as IncidentEventId, channelId: 'c' as ChannelId }],
      c.now(),
    );
    const service = new SenderService(
      w.deliveries,
      w.events,
      w.monitors,
      w.channels,
      { webhook: sender, telegram: sender, email: sender },
      { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
      c,
      logger,
      () => 0.5,
    );
    const [delivery] = await w.deliveries.forEvents(['opened-down' as IncidentEventId]);
    if (!delivery) throw new Error('expected a delivery');
    return { service, c, deliveries: w.deliveries, id: delivery.id };
  }

  it('retries a retryable failure with backoff, then delivers with the same idempotency key', async () => {
    const sender = scripted({ kind: 'retryable', status: 503, error: 'HTTP 503' });
    const { service, c, deliveries, id } = await setup(sender);
    expect(await service.deliverDue()).toBe(1);
    expect(await deliveries.get(id)).toMatchObject({
      status: 'retry_scheduled',
      lastError: 'HTTP 503',
    });
    expect(await service.deliverDue()).toBe(0); // not due yet: 0.5 x 1000 ms
    c.advance(500);
    expect(await service.deliverDue()).toBe(1);
    expect(await deliveries.get(id)).toMatchObject({ status: 'delivered', lastError: null });
    expect(new Set(sender.keys).size).toBe(1);
    expect(
      (await deliveries.attemptsOf([id])).map((a) => [a.attemptNo, a.outcome, a.responseStatus]),
    ).toEqual([
      [1, 'retryable', 503],
      [2, 'success', 204],
    ]);
  });

  it('a fatal response is dead at once', async () => {
    const { service, deliveries, id } = await setup(
      scripted({ kind: 'fatal', status: 404, error: 'HTTP 404' }),
    );
    await service.deliverDue();
    expect(await deliveries.get(id)).toMatchObject({ status: 'dead', lastError: 'HTTP 404' });
  });

  it('gives up after maxAttempts retryable failures', async () => {
    const failure: SendOutcome = { kind: 'retryable', status: 500, error: 'HTTP 500' };
    const { service, c, deliveries, id } = await setup(scripted(failure, failure, failure));
    for (let i = 0; i < 3; i += 1) {
      await service.deliverDue();
      c.advance(10_000);
    }
    expect(await deliveries.get(id)).toMatchObject({ status: 'dead', attempts: 3 });
  });

  it('a deleted channel is a fatal attempt, not a crash', async () => {
    const { service, deliveries, id } = await setup(scripted(), []);
    await service.deliverDue();
    expect(await deliveries.get(id)).toMatchObject({
      status: 'dead',
      lastError: 'channel deleted',
    });
  });

  it('a lease that expired too often does not exceed the attempt budget', async () => {
    const sender = scripted();
    const { service, c, deliveries, id } = await setup(sender);
    for (let i = 0; i < 4; i += 1) {
      await deliveries.claimDue(c.now(), 10, 1000); // a worker claims and crashes
      c.advance(1001);
    }
    await service.deliverDue();
    expect(sender.keys).toEqual([]); // not sent a fifth time
    expect(await deliveries.get(id)).toMatchObject({
      status: 'dead',
      lastError: 'attempts exhausted',
    });
  });
});

describe('DeliveriesService (SC-07)', () => {
  async function deadDelivery(): Promise<{ service: DeliveriesService; id: DeliveryId }> {
    const w = world({ channels: [channel('mine')] });
    const c = clock();
    await w.deliveries.createMany(
      [{ incidentEventId: 'e' as IncidentEventId, channelId: 'mine' as ChannelId }],
      c.now(),
    );
    const [claimed] = await w.deliveries.claimDue(c.now(), 1, 1000);
    if (!claimed) throw new Error('expected a claimed delivery');
    const attempt = {
      startedAt: c.now(),
      durationMs: 1,
      outcome: 'fatal' as const,
      responseStatus: 410,
      error: 'HTTP 410',
    };
    await w.deliveries.recordAttempts(
      [{ deliveryId: claimed.id, attempt, decision: { status: 'dead' } }],
      c.now(),
    );
    return { service: new DeliveriesService(w.deliveries, w.channels, c, logger), id: claimed.id };
  }

  const asOwner = <T>(fn: () => Promise<T>): Promise<T> =>
    runInContext({ bpId: 'bp', kind: 'http', actorId: owner }, fn);

  it('re-queues a dead delivery once; a second retry is a conflict', async () => {
    const { service, id } = await deadDelivery();
    await expect(asOwner(() => service.retry(id))).resolves.toMatchObject({
      status: 'pending',
      attempts: 0,
    });
    await expect(asOwner(() => service.retry(id))).rejects.toBeInstanceOf(ConflictError);
  });

  it('a delivery to someone else’s channel is not found', async () => {
    const w = world({ channels: [] });
    const { id } = await deadDelivery();
    const foreign = new DeliveriesService(w.deliveries, w.channels, clock(), logger);
    await expect(asOwner(() => foreign.retry(id))).rejects.toBeInstanceOf(NotFoundError);
  });

  it('lists by status within the owner’s channels', async () => {
    const { service } = await deadDelivery();
    expect(await asOwner(() => service.list({ status: 'dead', limit: 10 }))).toHaveLength(1);
    expect(await asOwner(() => service.list({ status: 'delivered', limit: 10 }))).toHaveLength(0);
    expect(await asOwner(() => service.forEvents([]))).toEqual({ deliveries: [], attempts: [] });
  });
});
