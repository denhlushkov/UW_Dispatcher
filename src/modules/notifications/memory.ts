import { randomUUID } from 'node:crypto';

import type { ChannelId } from '../catalog/index.js';
import type { IncidentEventId } from '../incident-engine/index.js';
import { defer } from '../../shared/defer.js';
import { addMs } from '../../shared/time.js';
import {
  idempotencyKeyOf,
  type Delivery,
  type DeliveryAttempt,
  type DeliveryId,
  type DeliveryStatus,
} from './domain/delivery.js';

import type { AttemptResult, DeliveriesRepository, NewDelivery } from './ports.js';

type Row = Delivery & { leaseUntil: Date | null };

function toDelivery({ leaseUntil: _leaseUntil, ...delivery }: Row): Delivery {
  return structuredClone(delivery);
}

/** In-memory delivery queue with the same lease and idempotency semantics as the SQL one. */
class MemoryDeliveries implements DeliveriesRepository {
  private readonly rows = new Map<DeliveryId, Row>();
  private readonly attempts: DeliveryAttempt[] = [];

  createMany(rows: readonly NewDelivery[], at: Date): Promise<number> {
    return defer(() => {
      const keys = new Set([...this.rows.values()].map((r) => r.idempotencyKey));
      let created = 0;
      for (const row of rows) {
        const key = idempotencyKeyOf(row.incidentEventId, row.channelId);
        if (keys.has(key)) continue; // ON CONFLICT (idempotency_key) DO NOTHING
        keys.add(key);
        const delivery: Row = {
          id: randomUUID() as DeliveryId,
          incidentEventId: row.incidentEventId,
          channelId: row.channelId,
          idempotencyKey: key,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: at,
          lastError: null,
          createdAt: at,
          deliveredAt: null,
          leaseUntil: null,
        };
        this.rows.set(delivery.id, delivery);
        created += 1;
      }
      return created;
    });
  }

  claimDue(now: Date, limit: number, leaseMs: number): Promise<Delivery[]> {
    return defer(() => {
      const due = [...this.rows.values()]
        .filter(
          (r) =>
            ((r.status === 'pending' || r.status === 'retry_scheduled') &&
              r.nextAttemptAt !== null &&
              r.nextAttemptAt <= now) ||
            (r.status === 'in_flight' && r.leaseUntil !== null && r.leaseUntil < now),
        )
        .sort((a, b) => (a.nextAttemptAt?.getTime() ?? 0) - (b.nextAttemptAt?.getTime() ?? 0))
        .slice(0, limit);
      for (const row of due)
        Object.assign(row, {
          status: 'in_flight',
          attempts: row.attempts + 1,
          leaseUntil: addMs(now, leaseMs),
        });
      return due.map(toDelivery);
    });
  }

  recordAttempts(results: readonly AttemptResult[], now: Date): Promise<void> {
    return defer(() => {
      for (const { deliveryId: id, attempt, decision } of results) {
        const row = this.rows.get(id);
        if (!row) continue;
        const attemptNo =
          Math.max(0, ...this.attempts.filter((a) => a.deliveryId === id).map((a) => a.attemptNo)) +
          1;
        this.attempts.push({ ...attempt, deliveryId: id, attemptNo });
        row.leaseUntil = null;
        row.lastError = attempt.error;
        switch (decision.status) {
          case 'delivered':
            Object.assign(row, { status: 'delivered', deliveredAt: now, nextAttemptAt: null });
            break;
          case 'retry_scheduled':
            Object.assign(row, {
              status: 'retry_scheduled',
              nextAttemptAt: addMs(now, decision.delayMs),
            });
            break;
          case 'dead':
            Object.assign(row, { status: 'dead', nextAttemptAt: null });
            break;
        }
      }
    });
  }

  list(filter: {
    channelIds: readonly ChannelId[];
    status?: DeliveryStatus;
    limit: number;
  }): Promise<Delivery[]> {
    return defer(() => {
      const channels = new Set(filter.channelIds);
      return [...this.rows.values()]
        .filter(
          (r) =>
            channels.has(r.channelId) &&
            (filter.status === undefined || r.status === filter.status),
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, filter.limit)
        .map(toDelivery);
    });
  }

  forEvents(eventIds: readonly IncidentEventId[]): Promise<Delivery[]> {
    return defer(() => {
      const wanted = new Set(eventIds);
      return [...this.rows.values()].filter((r) => wanted.has(r.incidentEventId)).map(toDelivery);
    });
  }

  attemptsOf(deliveryIds: readonly DeliveryId[]): Promise<DeliveryAttempt[]> {
    return defer(() => {
      const wanted = new Set(deliveryIds);
      return this.attempts.filter((a) => wanted.has(a.deliveryId)).map((a) => structuredClone(a));
    });
  }

  get(id: DeliveryId): Promise<Delivery | null> {
    return defer(() => {
      const row = this.rows.get(id);
      return row ? toDelivery(row) : null;
    });
  }

  retryDead(id: DeliveryId, now: Date): Promise<Delivery | null> {
    return defer(() => {
      const row = this.rows.get(id);
      if (row?.status !== 'dead') return null;
      Object.assign(row, { status: 'pending', attempts: 0, nextAttemptAt: now, lastError: null });
      return toDelivery(row);
    });
  }
}

export function createMemoryDeliveries(): DeliveriesRepository {
  return new MemoryDeliveries();
}
