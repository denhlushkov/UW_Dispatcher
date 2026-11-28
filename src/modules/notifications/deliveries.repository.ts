import type { ChannelId } from '../catalog/index.js';
import type { IncidentEventId } from '../incident-engine/index.js';
import type { Database } from '../../platform/db/database.js';
import {
  idempotencyKeyOf,
  type AttemptOutcome,
  type Delivery,
  type DeliveryAttempt,
  type DeliveryId,
  type DeliveryStatus,
} from './domain/delivery.js';
import type { DeliveryDecision } from './domain/retry.js';
import type { AttemptRecord, DeliveriesRepository, NewDelivery } from './ports.js';

interface DeliveryRow {
  id: string;
  incident_event_id: string;
  channel_id: string;
  idempotency_key: string;
  status: DeliveryStatus;
  attempts: number;
  next_attempt_at: Date | null;
  last_error: string | null;
  created_at: Date;
  delivered_at: Date | null;
}

interface AttemptRow {
  delivery_id: string;
  attempt_no: number;
  started_at: Date;
  duration_ms: number;
  outcome: AttemptOutcome;
  response_status: number | null;
  error: string | null;
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id as DeliveryId,
    incidentEventId: row.incident_event_id as IncidentEventId,
    channelId: row.channel_id as ChannelId,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
  };
}

function toAttempt(row: AttemptRow): DeliveryAttempt {
  return {
    deliveryId: row.delivery_id as DeliveryId,
    attemptNo: row.attempt_no,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
    outcome: row.outcome,
    responseStatus: row.response_status,
    error: row.error,
  };
}

/** The delivery queue lives in PostgreSQL (adr/0003): one source of truth for state and journal. */
class PgDeliveries implements DeliveriesRepository {
  constructor(private readonly db: Database) {}

  async createMany(rows: readonly NewDelivery[], at: Date): Promise<number> {
    const events = rows.map((r) => r.incidentEventId);
    const channels = rows.map((r) => r.channelId);
    const keys = rows.map((r) => idempotencyKeyOf(r.incidentEventId, r.channelId));
    const result = await this.db.query(
      'deliveries.create-many',
      (sql) => sql`
        insert into deliveries (incident_event_id, channel_id, idempotency_key, status, next_attempt_at)
        select e, c, k, 'pending', ${at}
        from unnest(${events}::uuid[], ${channels}::uuid[], ${keys}::text[]) as t(e, c, k)
        on conflict (idempotency_key) do nothing`,
    );
    return result.count;
  }

  /** SC-05 lease: SKIP LOCKED lets any number of senders work the queue without collisions. */
  async claimDue(now: Date, limit: number, leaseMs: number): Promise<Delivery[]> {
    const rows = await this.db.query(
      'deliveries.claim-due',
      (sql) => sql<DeliveryRow[]>`
        update deliveries d set
          status = 'in_flight',
          attempts = d.attempts + 1,
          lease_until = ${now}::timestamptz + make_interval(secs => ${leaseMs / 1000})
        where d.id in (
          select id from deliveries
          where (status in ('pending', 'retry_scheduled') and next_attempt_at <= ${now})
             or (status = 'in_flight' and lease_until < ${now})
          order by next_attempt_at
          limit ${limit}
          for update skip locked)
        returning *`,
    );
    return rows.map(toDelivery);
  }

  async recordAttempt(
    id: DeliveryId,
    attempt: AttemptRecord,
    decision: DeliveryDecision,
    now: Date,
  ): Promise<void> {
    const nextAttemptAt =
      decision.status === 'retry_scheduled' ? new Date(now.getTime() + decision.delayMs) : null;
    const deliveredAt = decision.status === 'delivered' ? now : null;
    await this.db.transaction('deliveries.record-attempt', async (tx) => {
      // attempt_no continues the journal across manual retries, which reset `attempts`.
      await tx.query(
        'attempt.insert',
        (sql) => sql`
          insert into delivery_attempts
            (delivery_id, attempt_no, started_at, duration_ms, outcome, response_status, error)
          values (${id},
            (select coalesce(max(attempt_no), 0) + 1 from delivery_attempts where delivery_id = ${id}),
            ${attempt.startedAt}, ${attempt.durationMs}, ${attempt.outcome}, ${attempt.responseStatus},
            ${attempt.error})`,
      );
      await tx.query(
        'delivery.update',
        (sql) => sql`
          update deliveries set status = ${decision.status}, lease_until = null,
            last_error = ${attempt.error}, next_attempt_at = ${nextAttemptAt}, delivered_at = ${deliveredAt}
          where id = ${id}`,
      );
    });
  }

  async list(filter: {
    channelIds: readonly ChannelId[];
    status?: DeliveryStatus;
    limit: number;
  }): Promise<Delivery[]> {
    const rows = await this.db.query(
      'deliveries.list',
      (sql) => sql<DeliveryRow[]>`
        select * from deliveries
        where channel_id = any(${[...filter.channelIds]}::uuid[])
          ${filter.status === undefined ? sql`` : sql`and status = ${filter.status}`}
        order by created_at desc
        limit ${filter.limit}`,
    );
    return rows.map(toDelivery);
  }

  async forEvents(eventIds: readonly IncidentEventId[]): Promise<Delivery[]> {
    const rows = await this.db.query(
      'deliveries.for-events',
      (sql) => sql<DeliveryRow[]>`
        select * from deliveries
        where incident_event_id = any(${[...eventIds]}::uuid[]) order by created_at`,
    );
    return rows.map(toDelivery);
  }

  async attemptsOf(deliveryIds: readonly DeliveryId[]): Promise<DeliveryAttempt[]> {
    const rows = await this.db.query(
      'attempts.of',
      (sql) => sql<AttemptRow[]>`
        select delivery_id, attempt_no, started_at, duration_ms, outcome, response_status, error
        from delivery_attempts where delivery_id = any(${[...deliveryIds]}::uuid[])
        order by delivery_id, attempt_no`,
    );
    return rows.map(toAttempt);
  }

  async get(id: DeliveryId): Promise<Delivery | null> {
    const [row] = await this.db.query(
      'deliveries.get',
      (sql) => sql<DeliveryRow[]>`select * from deliveries where id = ${id}`,
    );
    return row ? toDelivery(row) : null;
  }

  async retryDead(id: DeliveryId, now: Date): Promise<Delivery | null> {
    const [row] = await this.db.query(
      'deliveries.retry-dead',
      (sql) => sql<DeliveryRow[]>`
        update deliveries set status = 'pending', attempts = 0, next_attempt_at = ${now},
          last_error = null, lease_until = null
        where id = ${id} and status = 'dead'
        returning *`,
    );
    return row ? toDelivery(row) : null;
  }
}

export function createPgDeliveries(db: Database): DeliveriesRepository {
  return new PgDeliveries(db);
}
