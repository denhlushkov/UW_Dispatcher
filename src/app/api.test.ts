import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildServer } from '../api/index.js';
import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { createContainer, type Container } from './container.js';

/**
 * The prototype's main scenarios through the HTTP API on in-memory storage: register,
 * channel, monitor, checks against a controllable target, incident lifecycle, deliveries,
 * error format, and the NFR-05 promise that every log line carries the request's bpId.
 */
const lines: Record<string, unknown>[] = [];
const sink = new Writable({
  write(chunk: Buffer, _encoding, callback) {
    for (const line of chunk.toString().split('\n').filter(Boolean))
      lines.push(JSON.parse(line) as Record<string, unknown>);
    callback();
  },
});

let targetStatus = 200;
let target: Server;
let targetUrl = '';
let webhookHits: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let receiver: Server;
let receiverUrl = '';
let app: FastifyInstance;
let container: Container;
let auth: { authorization: string };
let notReady = false;

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

beforeAll(async () => {
  target = createServer((_req, res) => res.writeHead(targetStatus).end());
  targetUrl = await listen(target);
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      webhookHits.push({ headers: req.headers, body });
      res.writeHead(204).end();
    });
  });
  receiverUrl = await listen(receiver);

  const env = loadEnv({ NODE_ENV: 'test', LOG_LEVEL: 'debug' });
  const logger = createLogger(env, sink);
  container = await createContainer(env, logger, 'api');
  app = buildServer({
    logger,
    services: container.services,
    idempotency: container.idempotency,
    health: {
      version: {
        sha: 'test-sha',
        version: '0.0.0',
        startedAt: 'now',
        role: 'api',
        storage: 'memory',
      },
      readiness: () =>
        Promise.resolve({ ready: !notReady, checks: { database: notReady ? 'down' : 'ok' } }),
    },
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await container.close();
  target.close();
  receiver.close();
});

describe('deployment endpoints (lab 4)', () => {
  it('/version reports the deployed commit without authentication', async () => {
    const response = await app.inject({ method: 'GET', url: '/version' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ sha: 'test-sha', role: 'api' });
  });

  it('/ready is 200 when ready and 503 otherwise, so a not-ready instance gets no traffic', async () => {
    expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(200);
    notReady = true;
    const response = await app.inject({ method: 'GET', url: '/ready' });
    notReady = false;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'not ready', checks: { database: 'down' } });
  });
});

describe('prototype scenarios over HTTP (memory storage)', () => {
  let monitorId = '';
  let channelId = '';

  it('SC-01 registers a user and authenticates with the returned key', async () => {
    const registered = await app.inject({
      method: 'POST',
      url: '/v1/users',
      payload: { email: 'Ops@Example.com' },
    });
    expect(registered.statusCode).toBe(201);
    const body = registered.json<{ apiKey: string; email: string }>();
    expect(body.email).toBe('ops@example.com');
    expect(body.apiKey).toMatch(/^uwk_/);
    auth = { authorization: `Bearer ${body.apiKey}` };

    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: auth });
    expect(me.statusCode).toBe(200);
    const duplicate = await app.inject({
      method: 'POST',
      url: '/v1/users',
      payload: { email: 'ops@example.com' },
    });
    expect(duplicate.statusCode).toBe(409);
    const anonymous = await app.inject({ method: 'GET', url: '/v1/monitors' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('creates a webhook channel and never returns its secret', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/v1/channels',
      headers: auth,
      payload: {
        name: 'hook',
        kind: 'webhook',
        config: { url: `${receiverUrl}/hook`, signingSecret: 'super-secret-signing-key' },
      },
    });
    expect(created.statusCode).toBe(201);
    const channel = created.json<{ id: string; config: { signingSecret: string } }>();
    expect(channel.config.signingSecret).toBe('[redacted]');
    channelId = channel.id;
  });

  it('SC-02 creates a monitor with a subscription; validation errors are problem+json', async () => {
    const invalid = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: { name: 'x', url: targetUrl, timeoutMs: 1000, degradedLatencyMs: 1500 },
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.headers['content-type']).toContain('application/problem+json');
    expect(invalid.json<{ errors: { path: string }[] }>().errors[0]?.path).toBe(
      'degradedLatencyMs',
    );

    const created = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: {
        name: 'target',
        url: targetUrl,
        failureThreshold: 2,
        recoveryThreshold: 1,
        channels: [{ channelId }],
      },
    });
    expect(created.statusCode).toBe(201);
    const monitor = created.json<{ id: string; health: { state: string }; channels: unknown[] }>();
    expect(monitor.health.state).toBe('UNKNOWN');
    expect(monitor.channels).toHaveLength(1);
    monitorId = monitor.id;
  });

  it('SC-03..SC-05 fail twice -> DOWN incident -> webhook delivered with signature and idempotency key', async () => {
    targetStatus = 503;
    const first = await app.inject({
      method: 'POST',
      url: `/v1/monitors/${monitorId}/checks`,
      headers: auth,
    });
    expect(first.json<{ health: { state: string } }>().health.state).toBe('DEGRADED');
    const second = await app.inject({
      method: 'POST',
      url: `/v1/monitors/${monitorId}/checks`,
      headers: auth,
    });
    expect(second.json<{ health: { state: string } }>().health.state).toBe('DOWN');

    webhookHits = [];
    expect(await container.workers.dispatch.dispatchOutbox()).toEqual({ events: 2, deliveries: 2 });
    expect(await container.workers.dispatch.dispatchOutbox()).toEqual({ events: 0, deliveries: 0 });
    expect(await container.workers.sender.deliverDue()).toBe(2);
    expect(webhookHits).toHaveLength(2);
    for (const hit of webhookHits) {
      expect(hit.headers['x-uw-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(hit.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/);
    }
    expect(
      webhookHits
        .map((hit) => (JSON.parse(hit.body) as { event: { kind: string } }).event.kind)
        .sort(),
    ).toEqual(['escalated', 'opened']);

    const incidents = await app.inject({
      method: 'GET',
      url: '/v1/incidents?status=open',
      headers: auth,
    });
    const [incident] = incidents.json<{ items: { id: string; severity: string }[] }>().items;
    expect(incident?.severity).toBe('down');

    const details = await app.inject({
      method: 'GET',
      url: `/v1/incidents/${incident?.id ?? ''}`,
      headers: auth,
    });
    const body = details.json<{
      events: unknown[];
      deliveries: { status: string; journal: unknown[] }[];
    }>();
    expect(body.events).toHaveLength(2);
    expect(body.deliveries.map((d) => d.status)).toEqual(['delivered', 'delivered']);
    expect(body.deliveries.every((d) => d.journal.length === 1)).toBe(true);

    const ack = await app.inject({
      method: 'POST',
      url: `/v1/incidents/${incident?.id ?? ''}/acknowledge`,
      headers: auth,
    });
    expect(ack.statusCode).toBe(200);
  });

  it('SC-03 recovery resolves the incident; SC-08 stats reflect the checks', async () => {
    targetStatus = 200;
    const check = await app.inject({
      method: 'POST',
      url: `/v1/monitors/${monitorId}/checks`,
      headers: auth,
    });
    expect(check.json<{ health: { state: string } }>().health.state).toBe('OK');
    const open = await app.inject({
      method: 'GET',
      url: '/v1/incidents?status=open',
      headers: auth,
    });
    expect(open.json<{ items: unknown[] }>().items).toHaveLength(0);

    const stats = await app.inject({
      method: 'GET',
      url: `/v1/monitors/${monitorId}/stats`,
      headers: auth,
    });
    const body = stats.json<{ total: number; fail: number; up: number; incidents: number }>();
    expect(body).toMatchObject({ total: 3, fail: 2, up: 1, incidents: 1 });
  });

  it('SC-06 optimistic locking, pause blocks manual checks, delete hides the monitor', async () => {
    const stale = await app.inject({
      method: 'PATCH',
      url: `/v1/monitors/${monitorId}`,
      headers: auth,
      payload: { version: 99, name: 'renamed' },
    });
    expect(stale.statusCode).toBe(409);
    const ok = await app.inject({
      method: 'PATCH',
      url: `/v1/monitors/${monitorId}`,
      headers: auth,
      payload: { version: 1, name: 'renamed' },
    });
    expect(ok.json<{ version: number; name: string }>()).toMatchObject({
      version: 2,
      name: 'renamed',
    });

    await app.inject({ method: 'POST', url: `/v1/monitors/${monitorId}/pause`, headers: auth });
    const blocked = await app.inject({
      method: 'POST',
      url: `/v1/monitors/${monitorId}/checks`,
      headers: auth,
    });
    expect(blocked.statusCode).toBe(409);

    const removed = await app.inject({
      method: 'DELETE',
      url: `/v1/monitors/${monitorId}`,
      headers: auth,
    });
    expect(removed.statusCode).toBe(204);
    const gone = await app.inject({
      method: 'GET',
      url: `/v1/monitors/${monitorId}`,
      headers: auth,
    });
    expect(gone.statusCode).toBe(404);
  });

  it('NFR-08 a foreign monitor is indistinguishable from a missing one', async () => {
    const other = await app.inject({
      method: 'POST',
      url: '/v1/users',
      payload: { email: 'other@example.com' },
    });
    const otherAuth = { authorization: `Bearer ${other.json<{ apiKey: string }>().apiKey}` };
    const mine = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: { name: 'mine', url: targetUrl },
    });
    const foreign = await app.inject({
      method: 'GET',
      url: `/v1/monitors/${mine.json<{ id: string }>().id}`,
      headers: otherAuth,
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/v1/monitors/00000000-0000-4000-8000-000000000000',
      headers: otherAuth,
    });
    expect(foreign.statusCode).toBe(404);
    expect(foreign.json<{ detail: string }>().detail).toBe(
      missing.json<{ detail: string }>().detail,
    );
  });

  it('NFR-05 every log line of a request carries the bpId returned in X-Bp-Id', async () => {
    lines.length = 0;
    const response = await app.inject({
      method: 'POST',
      url: '/v1/monitors',
      headers: auth,
      payload: { name: 'traced', url: targetUrl },
    });
    const bpId = response.headers['x-bp-id'];
    expect(typeof bpId).toBe('string');
    const requestLines = lines.filter((line) => line['bpId'] === bpId);
    expect(requestLines.map((line) => line['msg'])).toEqual(
      expect.arrayContaining(['request received', 'monitor created', 'request completed']),
    );
    expect(lines.every((line) => line['bpId'] === bpId)).toBe(true);
  });
});
