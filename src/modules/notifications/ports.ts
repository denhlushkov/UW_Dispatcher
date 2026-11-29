import type {
  AlertChannel,
  ChannelId,
  Monitor,
  MonitorId,
  Subscription,
} from '../catalog/index.js';
import type { IncidentEvent, IncidentEventId, PendingEvent } from '../incident-engine/index.js';
import type { Delivery, DeliveryAttempt, DeliveryId, DeliveryStatus } from './domain/delivery.js';
import type { AlertMessage } from './domain/message.js';
import type { DeliveryDecision, SendOutcome } from '@uw/delivery-engine';

export interface NewDelivery {
  incidentEventId: IncidentEventId;
  channelId: ChannelId;
}

export type AttemptRecord = Omit<DeliveryAttempt, 'deliveryId' | 'attemptNo'>;

/** The outcome of one send and what it means for the delivery. */
export interface AttemptResult {
  deliveryId: DeliveryId;
  attempt: AttemptRecord;
  decision: DeliveryDecision;
}

export interface DeliveriesRepository {
  /** `ON CONFLICT (idempotency_key) DO NOTHING`; returns how many were actually created. */
  createMany(rows: readonly NewDelivery[], at: Date): Promise<number>;
  /**
   * Leases up to `limit` due deliveries (pending/retry_scheduled whose time has come, or
   * in_flight whose lease expired), marks them in_flight and increments `attempts`.
   * Concurrent callers never get the same row (`FOR UPDATE SKIP LOCKED`).
   */
  claimDue(now: Date, limit: number, leaseMs: number): Promise<Delivery[]>;
  /** One transaction for a whole batch: append every attempt, apply every decision. */
  recordAttempts(results: readonly AttemptResult[], now: Date): Promise<void>;
  /** Newest first. */
  list(filter: {
    channelIds: readonly ChannelId[];
    status?: DeliveryStatus;
    limit: number;
  }): Promise<Delivery[]>;
  forEvents(eventIds: readonly IncidentEventId[]): Promise<Delivery[]>;
  attemptsOf(deliveryIds: readonly DeliveryId[]): Promise<DeliveryAttempt[]>;
  get(id: DeliveryId): Promise<Delivery | null>;
  /** `dead` -> `pending` with `attempts = 0`; null when the delivery is not dead. */
  retryDead(id: DeliveryId, now: Date): Promise<Delivery | null>;
}

/** One transport (webhook, Telegram, email). Must not throw: failures are outcomes. */
export interface ChannelSender {
  send(message: AlertMessage, channel: AlertChannel, idempotencyKey: string): Promise<SendOutcome>;
}

/** What notifications reads from incident-engine (structurally: IncidentsService). */
export interface EventSource {
  pendingEvents(limit: number): Promise<PendingEvent[]>;
  markDispatched(ids: readonly IncidentEventId[]): Promise<void>;
  getEvents(ids: readonly IncidentEventId[]): Promise<IncidentEvent[]>;
}

/** What notifications reads from catalog (structurally: MonitorsService). */
export interface MonitorDirectory {
  getMany(ids: readonly MonitorId[]): Promise<Monitor[]>;
  subscriptionsFor(monitorIds: readonly MonitorId[]): Promise<Subscription[]>;
}

/** What notifications reads from catalog (structurally: ChannelsService). */
export interface ChannelDirectory {
  getMany(ids: readonly ChannelId[]): Promise<AlertChannel[]>;
  ownedIds(): Promise<ChannelId[]>;
}
