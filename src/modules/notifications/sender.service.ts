import {
  createDeliveryEngine,
  type DeliveryEngine,
  type RetryPolicy,
  type SendOutcome,
} from '@uw/delivery-engine';

import type { AlertChannel, ChannelKind, Monitor } from '../catalog/index.js';
import type { IncidentEvent } from '../incident-engine/index.js';
import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import type { Delivery, DeliveryId } from './domain/delivery.js';
import type {
  ChannelDirectory,
  ChannelSender,
  DeliveriesRepository,
  EventSource,
  MonitorDirectory,
} from './ports.js';

/** Tuning of the pipeline (lab 5, measured in defense/lab5). */
export interface SenderOptions {
  /** Sends in flight per worker. */
  concurrency: number;
  /** Longer than any send (10 s transport timeout). */
  leaseMs: number;
  flushIntervalMs: number;
  /** One deliver-due job drains at most this long, then yields to the next tick. */
  maxDrainMs: number;
}

const DEFAULT_SENDER_OPTIONS: SenderOptions = {
  concurrency: 50,
  leaseMs: 60_000,
  flushIntervalMs: 200,
  maxDrainMs: 30_000,
};

/**
 * SC-05 on top of @uw/delivery-engine: this service only adapts the module's ports to the
 * library's — the repository is the engine's queue, and the transport loads the context of a
 * claimed batch (events, channels, monitors: three queries per batch) and picks the sender.
 */
export class SenderService {
  private readonly engine: DeliveryEngine;

  constructor(
    deliveries: DeliveriesRepository,
    private readonly events: EventSource,
    private readonly monitors: MonitorDirectory,
    private readonly channels: ChannelDirectory,
    private readonly senders: Readonly<Record<ChannelKind, ChannelSender>>,
    policy: RetryPolicy,
    clock: Clock,
    logger: Logger,
    random: () => number = Math.random,
    options: SenderOptions = DEFAULT_SENDER_OPTIONS,
  ) {
    this.engine = createDeliveryEngine<Delivery>(
      {
        queue: {
          claim: (now, limit, leaseMs) => deliveries.claimDue(now, limit, leaseMs),
          record: (results, now) =>
            deliveries.recordAttempts(
              results.map((r) => ({ ...r, deliveryId: r.deliveryId as DeliveryId })),
              now,
            ),
        },
        transport: { prepare: (batch) => this.prepare(batch) },
        clock,
        logger,
      },
      { ...options, policy, random },
    );
  }

  /** One deliver-due tick. Returns how many deliveries were attempted. */
  async deliverDue(): Promise<number> {
    return (await this.engine.drain()).claimed;
  }

  private async prepare(
    batch: readonly Delivery[],
  ): Promise<(delivery: Delivery) => Promise<SendOutcome>> {
    const events = await this.events.getEvents([...new Set(batch.map((d) => d.incidentEventId))]);
    const [channels, monitors] = await Promise.all([
      this.channels.getMany([...new Set(batch.map((d) => d.channelId))]),
      this.monitors.getMany([...new Set(events.map((e) => e.monitorId))]),
    ]);
    const eventsById = new Map<string, IncidentEvent>(events.map((e) => [e.id, e]));
    const channelsById = new Map<string, AlertChannel>(channels.map((c) => [c.id, c]));
    const monitorsById = new Map<string, Monitor>(monitors.map((m) => [m.id, m]));
    return (delivery) => {
      const channel = channelsById.get(delivery.channelId);
      const event = eventsById.get(delivery.incidentEventId);
      const monitor = event ? monitorsById.get(event.monitorId) : undefined;
      if (!channel)
        return Promise.resolve({ kind: 'fatal', status: null, error: 'channel deleted' });
      if (!event || !monitor)
        return Promise.resolve({ kind: 'fatal', status: null, error: 'event not found' });
      return this.senders[channel.config.kind].send(
        { event, monitor },
        channel,
        delivery.idempotencyKey,
      );
    };
  }
}
