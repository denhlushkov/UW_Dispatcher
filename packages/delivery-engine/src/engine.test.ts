import { describe, expect, it } from 'vitest';

import { createDeliveryEngine, type DeliveryEngineOptions } from './engine.js';
import type { SendOutcome } from './policy.js';
import type {
  AttemptResult,
  DeliveryQueue,
  DeliveryTransport,
  EngineLogger,
  LeasedDelivery,
} from './ports.js';

/**
 * The engine against an in-memory queue and a scripted transport — the library's own test
 * doubles, no application code. Timings are real but short (tens of ms).
 */
interface TestDelivery extends LeasedDelivery {
  latencyMs: number;
  outcome: SendOutcome;
}

const ok: SendOutcome = { kind: 'success', status: 204, error: null };
const silent: EngineLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
};
const clock = { now: () => new Date() };

function queueOf(
  deliveries: TestDelivery[],
): DeliveryQueue<TestDelivery> & { recorded: AttemptResult[]; writes: number; claims: number[] } {
  const waiting = [...deliveries];
  const state = {
    recorded: [] as AttemptResult[],
    writes: 0,
    claims: [] as number[],
    claim: (_now: Date, limit: number): Promise<TestDelivery[]> => {
      const batch = waiting.splice(0, limit).map((d) => ({ ...d, attempts: d.attempts + 1 }));
      state.claims.push(batch.length);
      return Promise.resolve(batch);
    },
    record: (results: readonly AttemptResult[]): Promise<void> => {
      state.writes += 1;
      state.recorded.push(...results);
      return Promise.resolve();
    },
  };
  return state;
}

function transportOf(
  finishedAt: Map<string, number>,
  prepared: number[] = [],
): DeliveryTransport<TestDelivery> {
  return {
    prepare: (batch) => {
      prepared.push(batch.length);
      return Promise.resolve(
        (delivery) =>
          new Promise((resolve) => {
            setTimeout(() => {
              finishedAt.set(delivery.id, performance.now());
              resolve(delivery.outcome);
            }, delivery.latencyMs);
          }),
      );
    },
  };
}

function delivery(
  id: string,
  latencyMs = 5,
  outcome: SendOutcome = ok,
  attempts = 0,
): TestDelivery {
  return { id, attempts, idempotencyKey: `event:${id}`, latencyMs, outcome };
}

const options: DeliveryEngineOptions = {
  policy: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
  concurrency: 4,
  leaseMs: 60_000,
  flushIntervalMs: 20,
  maxDrainMs: 10_000,
  random: () => 0.5,
};

describe('createDeliveryEngine', () => {
  it('delivers everything due and writes results in batches, not per delivery', async () => {
    const queue = queueOf(Array.from({ length: 40 }, (_, i) => delivery(`d${String(i)}`)));
    const prepared: number[] = [];
    const engine = createDeliveryEngine(
      { queue, transport: transportOf(new Map(), prepared), clock, logger: silent },
      options,
    );
    const stats = await engine.drain();
    expect(stats).toMatchObject({ claimed: 40, delivered: 40, retried: 0, dead: 0 });
    expect(queue.recorded.map((r) => r.decision.status)).toEqual(
      Array.from({ length: 40 }, () => 'delivered'),
    );
    expect(stats.writes).toBeLessThan(40);
    expect(prepared.reduce((a, b) => a + b, 0)).toBe(40); // context prepared once per claimed batch
  });

  it('a slow receiver holds one slot: every fast delivery finishes long before it (no head-of-line blocking)', async () => {
    const slow = delivery('slow', 400);
    const fast = Array.from({ length: 23 }, (_, i) => delivery(`fast${String(i)}`, 10));
    const finishedAt = new Map<string, number>();
    const startedAt = performance.now();
    const engine = createDeliveryEngine(
      {
        queue: queueOf([slow, ...fast]),
        transport: transportOf(finishedAt),
        clock,
        logger: silent,
      },
      { ...options, refillAt: 1 },
    );
    await engine.drain();
    const lastFast = Math.max(...fast.map((d) => finishedAt.get(d.id) ?? Infinity));
    // 23 fast sends on the 3 free slots take ~80 ms; a batch barrier would have made most of
    // them wait for the 400 ms send first.
    expect(lastFast - startedAt).toBeLessThan(250);
    expect((finishedAt.get('slow') ?? 0) - startedAt).toBeGreaterThanOrEqual(395);
  });

  it('decides per outcome: delivered, retry with backoff, dead on fatal and on the last attempt', async () => {
    const retryable: SendOutcome = { kind: 'retryable', status: 503, error: 'HTTP 503' };
    const queue = queueOf([
      delivery('ok'),
      delivery('retry', 5, retryable, 0), // attempt 1 of 3
      delivery('fatal', 5, { kind: 'fatal', status: 404, error: 'HTTP 404' }),
      delivery('last', 5, retryable, 2), // attempt 3 of 3
    ]);
    await createDeliveryEngine(
      { queue, transport: transportOf(new Map()), clock, logger: silent },
      options,
    ).drain();
    const decisions = Object.fromEntries(queue.recorded.map((r) => [r.deliveryId, r.decision]));
    expect(decisions).toEqual({
      ok: { status: 'delivered' },
      retry: { status: 'retry_scheduled', delayMs: 500 },
      fatal: { status: 'dead' },
      last: { status: 'dead' },
    });
    expect(queue.recorded.find((r) => r.deliveryId === 'retry')?.attempt).toMatchObject({
      outcome: 'retryable',
      responseStatus: 503,
      error: 'HTTP 503',
    });
  });

  it('a delivery past its attempt budget (lease expired too often) is dead without being sent', async () => {
    const finishedAt = new Map<string, number>();
    const queue = queueOf([delivery('crashy', 5, ok, 3)]); // claim makes it attempt 4 of 3
    await createDeliveryEngine(
      { queue, transport: transportOf(finishedAt), clock, logger: silent },
      options,
    ).drain();
    expect(finishedAt.has('crashy')).toBe(false);
    expect(queue.recorded[0]).toMatchObject({
      decision: { status: 'dead' },
      attempt: { outcome: 'fatal', error: 'attempts exhausted' },
    });
  });

  it('a transport that throws becomes a retryable attempt and does not stop the drain', async () => {
    const queue = queueOf([delivery('a'), delivery('b')]);
    const transport: DeliveryTransport<TestDelivery> = {
      prepare: () =>
        Promise.resolve((d) =>
          d.id === 'a' ? Promise.reject(new Error('socket hang up')) : Promise.resolve(ok),
        ),
    };
    const stats = await createDeliveryEngine(
      { queue, transport, clock, logger: silent },
      options,
    ).drain();
    expect(stats).toMatchObject({ delivered: 1, retried: 1 });
    expect(queue.recorded.find((r) => r.deliveryId === 'a')?.attempt.error).toBe('socket hang up');
  });

  it('stops claiming after maxDrainMs but still records what is in flight', async () => {
    const queue = queueOf(Array.from({ length: 50 }, (_, i) => delivery(`d${String(i)}`, 30)));
    const stats = await createDeliveryEngine(
      { queue, transport: transportOf(new Map()), clock, logger: silent },
      { ...options, maxDrainMs: 50 },
    ).drain();
    expect(stats.claimed).toBeGreaterThan(0);
    expect(stats.claimed).toBeLessThan(50);
    expect(queue.recorded).toHaveLength(stats.claimed);
  });

  it('refills only when enough slots are free, so claims stay batched', async () => {
    const queue = queueOf(Array.from({ length: 64 }, (_, i) => delivery(`d${String(i)}`, 5)));
    await createDeliveryEngine(
      { queue, transport: transportOf(new Map()), clock, logger: silent },
      { ...options, concurrency: 16, refillAt: 8 },
    ).drain();
    expect(queue.claims.slice(0, -1).every((size) => size >= 8)).toBe(true);
    expect(queue.claims.at(-1)).toBe(0); // the last claim found the queue empty
  });

  it('a failing claim surfaces only after the sends in flight are recorded', async () => {
    const queue = queueOf(Array.from({ length: 8 }, (_, i) => delivery(`d${String(i)}`, 20)));
    const claim = queue.claim.bind(queue);
    let claims = 0;
    queue.claim = (now, limit, leaseMs) => {
      claims += 1;
      return claims === 1
        ? claim(now, limit, leaseMs)
        : Promise.reject(new Error('connection terminated'));
    };
    const engine = createDeliveryEngine(
      { queue, transport: transportOf(new Map()), clock, logger: silent },
      { ...options, concurrency: 4, refillAt: 1 },
    );
    await expect(engine.drain()).rejects.toThrow('connection terminated');
    expect(queue.recorded.map((r) => r.deliveryId)).toEqual(['d0', 'd1', 'd2', 'd3']);
  });

  it('an empty queue costs one claim and no writes', async () => {
    const queue = queueOf([]);
    const stats = await createDeliveryEngine(
      { queue, transport: transportOf(new Map()), clock, logger: silent },
      options,
    ).drain();
    expect(stats).toEqual({ claimed: 0, delivered: 0, retried: 0, dead: 0, claims: 1, writes: 0 });
  });
});
