import type { AlertChannel, ChannelKind, Monitor } from '../catalog/index.js';
import type { IncidentEvent } from '../incident-engine/index.js';
import type { Clock } from '../../platform/clock.js';
import type { Logger } from '../../platform/logger.js';
import type { Delivery, RetryPolicy } from './domain/delivery.js';
import { decideAfterAttempt, type SendOutcome } from './domain/retry.js';
import type {
  ChannelDirectory,
  ChannelSender,
  DeliveriesRepository,
  EventSource,
  MonitorDirectory,
} from './ports.js';

const CLAIM_BATCH = 50;
/** Longer than any send (10 s timeout): a live worker never loses its lease. */
const LEASE_MS = 60_000;

interface Context {
  events: Map<string, IncidentEvent>;
  channels: Map<string, AlertChannel>;
  monitors: Map<string, Monitor>;
}

/**
 * SC-05: lease due deliveries, send, journal the attempt, schedule a retry or give up.
 * Lookups for a batch are three queries in total, not three per delivery.
 */
export class SenderService {
  constructor(
    private readonly deliveries: DeliveriesRepository,
    private readonly events: EventSource,
    private readonly monitors: MonitorDirectory,
    private readonly channels: ChannelDirectory,
    private readonly senders: Readonly<Record<ChannelKind, ChannelSender>>,
    private readonly policy: RetryPolicy,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly random: () => number = Math.random,
  ) {}

  async deliverDue(): Promise<number> {
    const batch = await this.deliveries.claimDue(this.clock.now(), CLAIM_BATCH, LEASE_MS);
    if (batch.length === 0) return 0;
    const events = await this.events.getEvents([...new Set(batch.map((d) => d.incidentEventId))]);
    const [channels, monitors] = await Promise.all([
      this.channels.getMany([...new Set(batch.map((d) => d.channelId))]),
      this.monitors.getMany([...new Set(events.map((e) => e.monitorId))]),
    ]);
    const context: Context = {
      events: new Map(events.map((e) => [e.id, e])),
      channels: new Map(channels.map((c) => [c.id, c])),
      monitors: new Map(monitors.map((m) => [m.id, m])),
    };
    await Promise.all(batch.map((delivery) => this.deliverOne(delivery, context)));
    return batch.length;
  }

  private async deliverOne(delivery: Delivery, context: Context): Promise<void> {
    const startedAt = this.clock.now();
    const t0 = performance.now();
    const outcome = await this.attempt(delivery, context);
    const durationMs = Math.round(performance.now() - t0);
    const decision = decideAfterAttempt(
      outcome.kind,
      delivery.attempts,
      this.policy,
      this.random(),
    );
    await this.deliveries.recordAttempt(
      delivery.id,
      {
        startedAt,
        durationMs,
        outcome: outcome.kind,
        responseStatus: outcome.status,
        error: outcome.error,
      },
      decision,
      this.clock.now(),
    );
    const fields = {
      deliveryId: delivery.id,
      attempt: delivery.attempts,
      status: decision.status,
      error: outcome.error,
    };
    if (decision.status === 'dead') this.logger.warn(fields, 'delivery is dead');
    else this.logger.info(fields, `delivery ${decision.status}`);
  }

  private attempt(delivery: Delivery, context: Context): Promise<SendOutcome> {
    // A lease that expired repeatedly (crashing worker) must not exceed the attempt budget.
    if (delivery.attempts > this.policy.maxAttempts) {
      return Promise.resolve({ kind: 'fatal', status: null, error: 'attempts exhausted' });
    }
    const channel = context.channels.get(delivery.channelId);
    const event = context.events.get(delivery.incidentEventId);
    const monitor = event ? context.monitors.get(event.monitorId) : undefined;
    if (!channel) return Promise.resolve({ kind: 'fatal', status: null, error: 'channel deleted' });
    if (!event || !monitor)
      return Promise.resolve({ kind: 'fatal', status: null, error: 'event not found' });
    return this.senders[channel.config.kind].send(
      { event, monitor },
      channel,
      delivery.idempotencyKey,
    );
  }
}
