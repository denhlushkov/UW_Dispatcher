import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { buildServer } from '../../src/api/index.js';
import { createContainer, type Container } from '../../src/app/container.js';
import { loadEnv } from '../../src/platform/env.js';
import { createLogger } from '../../src/platform/logger.js';
import { defined } from '../support/adapters.js';
import { fakeReceiver, fakeTarget, type FakeReceiver, type FakeTarget } from '../support/http.js';

/**
 * The HTTP server on the real stack: Fastify + services + PostgreSQL repositories + BullMQ
 * producer. What only this level can show: SC-10 under concurrency, the composite FK through the
 * API, a signed webhook arriving over real HTTP, the bpId stored with the event, and 503 when the
 * database goes away.
 */
const SECRET = 'integration-signing-secret';
let app: FastifyInstance;
let container: Container;
let target: FakeTarget;
let receiver: FakeReceiver;
/** Registered as resources come up, so a failed setup still releases what it opened. */
const cleanups: (() => Promise<unknown>)[] = [];
let auth: { authorization: string };

beforeAll(async () => {
  target = await fakeTarget();
  cleanups.push(() => target.close());
  receiver = await fakeReceiver(SECRET);
  cleanups.push(() => receiver.close());
  const env = loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    STORAGE: 'postgres',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    QUEUE_PREFIX: inject('queuePrefix'),
    RETRY_BASE_DELAY_MS: '10',
  });
  container = await createContainer(env, createLogger(env), 'api');
  // The last test closes the pool on purpose; closing again is harmless.
  cleanups.push(() => container.close().catch(() => undefined));
  app = buildServer({
    logger: createLogger(env),
    services: container.services,
    idempotency: container.idempotency,
    health: {
      version: { sha: 'it', version: '0.0.0', startedAt: 'now', role: 'api', storage: 'postgres' },
      readiness: () => Promise.resolve({ ready: true, checks: {} }),
    },
  });
  cleanups.push(() => app.close());
  await app.ready();
  const registered = await app.inject({
    method: 'POST',
    url: '/v1/users',
    payload: { email: `api-pg-${String(Date.now())}@example.com` },
  });
  auth = { authorization: `Bearer ${registered.json<{ apiKey: string }>().apiKey}` };
});

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function createChannel(): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/v1/channels',
    headers: auth,
    payload: {
      name: `hook ${String(Date.now())}`,
      kind: 'webhook',
      config: { url: receiver.url, signingSecret: SECRET },
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}

describe('HTTP API on PostgreSQL', () => {
  it('SC-10: concurrent POSTs with one Idempotency-Key create exactly one monitor', async () => {
    const payload = { name: 'idempotent', url: target.url };
    const headers = { ...auth, 'idempotency-key': 'retry-after-timeout' };
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.inject({ method: 'POST', url: '/v1/monitors', headers, payload }),
      ),
    );
    const codes = responses.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 201).length).toBeGreaterThanOrEqual(1);
    expect(codes.every((c) => c === 201 || c === 409)).toBe(true);

    const replay = await app.inject({ method: 'POST', url: '/v1/monitors', headers, payload });
    const original = defined(
      responses.find((r) => r.statusCode === 201 && r.headers['idempotent-replayed'] === undefined),
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json<{ id: string }>().id).toBe(original.json<{ id: string }>().id);

    const list = await app.inject({ method: 'GET', url: '/v1/monitors', headers: auth });
    expect(
      list.json<{ items: { name: string }[] }>().items.filter((m) => m.name === 'idempotent'),
    ).toHaveLength(1);

    const mismatch = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers,
      payload: { ...payload, name: 'other' },
    });
    expect(mismatch.statusCode).toBe(422);
  });

  it('a subscription to a foreign channel is 404 through the composite FK', async () => {
    const other = await app.inject({
      method: 'POST',
      url: '/v1/users',
      payload: { email: `other-${String(Date.now())}@example.com` },
    });
    const otherAuth = { authorization: `Bearer ${other.json<{ apiKey: string }>().apiKey}` };
    const foreign = await app.inject({
      method: 'POST',
      url: '/v1/channels',
      headers: otherAuth,
      payload: { name: 'theirs', kind: 'email', config: { to: 'them@example.com' } },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: {
        name: 'sneaky',
        url: target.url,
        channels: [{ channelId: foreign.json<{ id: string }>().id }],
      },
    });
    expect(response.statusCode).toBe(404);
    expect(response.json<{ detail: string }>().detail).toBe('channel not found');
  });

  it('check -> incident -> fan-out -> signed webhook; the event keeps the bpId of the check request', async () => {
    const channelId = await createChannel();
    const created = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: {
        name: 'pipeline',
        url: target.url,
        failureThreshold: 1,
        channels: [{ channelId }],
      },
    });
    const monitorId = created.json<{ id: string }>().id;

    target.status = 500;
    receiver.script = [503];
    const check = await app.inject({
      method: 'POST',
      url: `/v1/monitors/${monitorId}/checks`,
      headers: auth,
    });
    expect(check.json<{ health: { state: string } }>().health.state).toBe('DOWN');
    const checkBpId = check.headers['x-bp-id'];

    expect(await container.workers.dispatch.dispatchOutbox()).toMatchObject({ deliveries: 1 });
    await container.workers.sender.deliverDue(); // 503 -> retry_scheduled
    await new Promise((resolve) => setTimeout(resolve, 50));
    await container.workers.sender.deliverDue(); // 204 -> delivered

    expect(receiver.received.map((r) => r.respondedWith)).toEqual([503, 204]);
    expect(receiver.received.every((r) => r.signatureValid)).toBe(true);
    const keys = new Set(receiver.received.map((r) => r.headers['idempotency-key']));
    expect(keys.size).toBe(1); // the same key on every attempt (adr/0003)

    const incidents = await app.inject({
      method: 'GET',
      url: `/v1/incidents?monitorId=${monitorId}`,
      headers: auth,
    });
    const incidentId = defined(incidents.json<{ items: { id: string }[] }>().items[0]).id;
    const details = await app.inject({
      method: 'GET',
      url: `/v1/incidents/${incidentId}`,
      headers: auth,
    });
    const body = details.json<{
      deliveries: { status: string; journal: { attemptNo: number; outcome: string }[] }[];
    }>();
    expect(body.deliveries).toEqual([
      expect.objectContaining({
        status: 'delivered',
        journal: [
          expect.objectContaining({ attemptNo: 1, outcome: 'retryable' }),
          expect.objectContaining({ attemptNo: 2, outcome: 'success' }),
        ],
      }),
    ]);

    const db = defined(container.db);
    const [event] = await db.query(
      'test.event-bp',
      (sql) =>
        sql<
          { bp_id: string }[]
        >`select bp_id from incident_events where incident_id = ${incidentId}`,
    );
    expect(event?.bp_id).toBe(checkBpId); // traceable from the delivery back to the HTTP request
  });

  it('when PostgreSQL is gone the API answers 503 with Retry-After and a bpId', async () => {
    await defined(container.db).close();
    const response = await app.inject({ method: 'GET', url: '/v1/monitors', headers: auth });
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.json<{ type: string; bpId: string }>()).toMatchObject({
      type: 'urn:uw:problem:dependency-unavailable',
      bpId: response.headers['x-bp-id'],
    });
  });
});
