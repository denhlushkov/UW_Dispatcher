import type { DeliveryDecision, SendOutcome } from './policy.js';

/**
 * Everything the engine needs from the outside, as interfaces (dependency injection). The engine
 * does not know PostgreSQL, HTTP frameworks, loggers or message formats; the application
 * provides implementations. `D` is the application's own delivery type.
 */

/** The minimum the engine reads from a leased delivery. */
export interface LeasedDelivery {
  id: string;
  /** Attempts including the one about to be made (incremented by the lease). */
  attempts: number;
  idempotencyKey: string;
}

export interface AttemptRecord {
  startedAt: Date;
  durationMs: number;
  outcome: SendOutcome['kind'];
  responseStatus: number | null;
  error: string | null;
}

export interface AttemptResult {
  deliveryId: string;
  attempt: AttemptRecord;
  decision: DeliveryDecision;
}

/**
 * The durable queue. `claim` leases up to `limit` due deliveries so that no concurrent claimer
 * gets them (and gives a delivery back once its lease expired: at-least-once). `record` persists
 * a batch of results atomically.
 */
export interface DeliveryQueue<D extends LeasedDelivery> {
  claim(now: Date, limit: number, leaseMs: number): Promise<D[]>;
  record(results: readonly AttemptResult[], now: Date): Promise<void>;
}

/**
 * Turns deliveries into sends. `prepare` is called once per claimed batch — the place to load
 * whatever context the batch needs in a few queries — and returns the per-delivery send.
 * A send must not throw: failures are outcomes.
 */
export interface DeliveryTransport<D extends LeasedDelivery> {
  prepare(batch: readonly D[]): Promise<(delivery: D) => Promise<SendOutcome>>;
}

export interface Clock {
  now(): Date;
}

/** Structured logging in the pino/bunyan call shape; any compatible logger fits. */
export interface EngineLogger {
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}
