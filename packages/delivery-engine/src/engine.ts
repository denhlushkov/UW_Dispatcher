import { decideAfterAttempt, type RetryPolicy, type SendOutcome } from './policy.js';
import type {
  AttemptResult,
  Clock,
  DeliveryQueue,
  DeliveryTransport,
  EngineLogger,
  LeasedDelivery,
} from './ports.js';

export interface DeliveryEngineOptions {
  policy: RetryPolicy;
  /** Sends in flight at once. A slow receiver holds one slot, never the whole batch. */
  concurrency: number;
  /** Lease of a claimed delivery; longer than any send (the transport's timeout). */
  leaseMs: number;
  /** Results are written in batches at most this often (no write per delivery). */
  flushIntervalMs: number;
  /** A drain stops claiming after this long; in-flight sends still finish and are recorded. */
  maxDrainMs: number;
  /** Claim again only once this many slots are free, so claims stay batched. Default: concurrency / 4. */
  refillAt?: number;
  /** Source of jitter, [0, 1). Injected for deterministic tests. */
  random?: () => number;
}

export interface DeliveryEngineDependencies<D extends LeasedDelivery> {
  queue: DeliveryQueue<D>;
  transport: DeliveryTransport<D>;
  clock: Clock;
  logger: EngineLogger;
}

export interface DrainStats {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
  claims: number;
  writes: number;
}

export interface DeliveryEngine {
  /** One run of the pipeline: until the queue has nothing due, or maxDrainMs elapsed. */
  drain(): Promise<DrainStats>;
}

const EXHAUSTED: SendOutcome = { kind: 'fatal', status: null, error: 'attempts exhausted' };

/**
 * At-least-once delivery as a pipeline (lab 5). The previous sender claimed one batch per tick
 * and held it until its slowest send returned: throughput was capped at one batch per poll
 * interval whatever the receivers' speed, and every batch occupied a job slot for as long as its
 * slowest receiver took (both measured in defense/lab5). Here every delivery occupies one of
 * `concurrency` slots; freed slots are refilled in batches within the same drain and results are
 * flushed in batches, so throughput follows the *average* receiver, not the slowest one.
 */
export function createDeliveryEngine<D extends LeasedDelivery>(
  dependencies: DeliveryEngineDependencies<D>,
  options: DeliveryEngineOptions,
): DeliveryEngine {
  const { queue, transport, clock, logger } = dependencies;
  const random = options.random ?? Math.random;
  const refillAt = Math.max(1, options.refillAt ?? Math.ceil(options.concurrency / 4));

  return {
    async drain(): Promise<DrainStats> {
      const stats: DrainStats = {
        claimed: 0,
        delivered: 0,
        retried: 0,
        dead: 0,
        claims: 0,
        writes: 0,
      };
      const startedAt = clock.now().getTime();
      const pending: AttemptResult[] = [];
      const inFlight = new Set<Promise<void>>();
      let exhausted = false;
      let lastFlush = clock.now().getTime();

      const flush = async (): Promise<void> => {
        lastFlush = clock.now().getTime();
        if (pending.length === 0) return;
        const batch = pending.splice(0, pending.length);
        await queue.record(batch, clock.now());
        stats.writes += 1;
        for (const { deliveryId, attempt, decision } of batch) {
          const fields = { deliveryId, status: decision.status, error: attempt.error };
          if (decision.status === 'dead') logger.warn(fields, 'delivery is dead');
          else logger.debug(fields, `delivery ${decision.status}`);
        }
      };

      const deliver = async (delivery: D, send: (d: D) => Promise<SendOutcome>): Promise<void> => {
        const attemptStartedAt = clock.now();
        const t0 = performance.now();
        // A lease that expired again and again (crashing workers) must not exceed the budget.
        const outcome =
          delivery.attempts > options.policy.maxAttempts
            ? EXHAUSTED
            : await send(delivery).catch((error: unknown): SendOutcome => ({
                // A transport that breaks its contract and throws must not stop the drain.
                kind: 'retryable',
                status: null,
                error: error instanceof Error ? error.message : 'transport failed',
              }));
        const decision = decideAfterAttempt(
          outcome.kind,
          delivery.attempts,
          options.policy,
          random(),
        );
        stats[
          decision.status === 'delivered'
            ? 'delivered'
            : decision.status === 'dead'
              ? 'dead'
              : 'retried'
        ] += 1;
        pending.push({
          deliveryId: delivery.id,
          attempt: {
            startedAt: attemptStartedAt,
            durationMs: Math.round(performance.now() - t0),
            outcome: outcome.kind,
            responseStatus: outcome.status,
            error: outcome.error,
          },
          decision,
        });
      };

      const refill = async (): Promise<void> => {
        const free = options.concurrency - inFlight.size;
        if (exhausted || free < (inFlight.size === 0 ? 1 : refillAt)) return;
        if (clock.now().getTime() - startedAt >= options.maxDrainMs) {
          exhausted = true;
          return;
        }
        const batch = await queue.claim(clock.now(), free, options.leaseMs);
        stats.claims += 1;
        if (batch.length === 0) {
          exhausted = true;
          return;
        }
        stats.claimed += batch.length;
        const send = await transport.prepare(batch);
        for (const delivery of batch) {
          const task: Promise<void> = deliver(delivery, send).finally(() => inFlight.delete(task));
          inFlight.add(task);
        }
      };

      // A failed claim or prepare (the database is gone) stops claiming, but the sends already
      // in flight still finish and are recorded before the error surfaces: otherwise their
      // results would be lost and the deliveries sent again after the lease (duplicates).
      let failure: { error: unknown } | undefined;
      const safeRefill = async (): Promise<void> => {
        try {
          await refill();
        } catch (error) {
          failure ??= { error };
          exhausted = true;
        }
      };

      await safeRefill();
      while (inFlight.size > 0) {
        // Wake on the next finished send or on the flush interval, whichever comes first.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          ...inFlight,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, options.flushIntervalMs);
          }),
        ]);
        clearTimeout(timer);
        if (clock.now().getTime() - lastFlush >= options.flushIntervalMs || inFlight.size === 0)
          await flush();
        await safeRefill();
      }
      await flush();
      if (stats.claimed > 0) logger.info({ ...stats }, 'deliveries drained');
      if (failure) throw failure.error;
      return stats;
    },
  };
}
