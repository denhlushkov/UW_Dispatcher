import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { defined } from '../support/adapters.js';
import {
  eventually,
  fakeReceiver,
  fakeTarget,
  type FakeReceiver,
  type FakeTarget,
} from '../support/http.js';

/**
 * End to end: the *built* api and worker processes (as deployed) on real PostgreSQL and Redis,
 * driven only through the public HTTP API, observed only through what leaves the system —
 * webhooks at a receiver and the processes' logs. Timings are shortened through env, not mocked.
 */
const SECRET = 'e2e-signing-secret-0001';
const logs: { process: string; line: Record<string, unknown> }[] = [];
const children: ChildProcess[] = [];
let target: FakeTarget;
let good: FakeReceiver;
let failing: FakeReceiver;
let base = '';

function start(
  entry: string,
  name: string,
  readyPattern: RegExp,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const child = spawn(process.execPath, [entry], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  return new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on('line', (text) => {
      try {
        logs.push({ process: name, line: JSON.parse(text) as Record<string, unknown> });
      } catch {
        logs.push({ process: name, line: { unparsed: text } });
      }
      const match = readyPattern.exec(text);
      if (match) resolve(match[1] ?? '');
    });
    child.stderr.on('data', (chunk: Buffer) =>
      logs.push({ process: name, line: { stderr: chunk.toString() } }),
    );
    child.once('exit', (code) => {
      reject(new Error(`${name} exited early with code ${String(code)}`));
    });
  });
}

beforeAll(async () => {
  for (const entry of ['dist/app/api.main.js', 'dist/app/worker.main.js']) {
    if (!existsSync(entry))
      throw new Error(`${entry} not found: run \`npm run build\` (npm run test:all does)`);
  }
  target = await fakeTarget();
  good = await fakeReceiver(SECRET);
  failing = await fakeReceiver(SECRET);
  failing.script = Array.from({ length: 50 }, () => 500);
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    STORAGE: 'postgres',
    DATABASE_URL: inject('databaseUrl'),
    REDIS_URL: inject('redisUrl'),
    QUEUE_PREFIX: inject('queuePrefix'),
    HTTP_PORT: '0',
    OUTBOX_POLL_MS: '200',
    DELIVERY_POLL_MS: '200',
    RECONCILE_EVERY_MS: '1000',
    RETRY_MAX_ATTEMPTS: '3',
    RETRY_BASE_DELAY_MS: '50',
    RETRY_MAX_DELAY_MS: '200',
  };
  base = await start('dist/app/api.main.js', 'api', /Server listening at (http:\/\/[^"\s]+)/, env);
  await start('dist/app/worker.main.js', 'worker', /"msg":"(background jobs started)"/, env);
});

afterAll(async () => {
  for (const child of children) child.kill();
  await Promise.all([target.close(), good.close(), failing.close()]);
});

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the JSON shape it expects
async function call<T>(
  method: string,
  path: string,
  apiKey?: string,
  body?: unknown,
): Promise<{ status: number; body: T; bpId: string | null }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: (text ? JSON.parse(text) : null) as T,
    bpId: response.headers.get('x-bp-id'),
  };
}

interface Delivery {
  id: string;
  status: string;
  channelId: string;
  journal?: { attemptNo: number; outcome: string }[];
}

describe('alerting end to end (api + worker + PostgreSQL + Redis)', () => {
  let key = '';
  let monitorId = '';
  let goodChannel = '';
  let failingChannel = '';

  it('registers, configures channels and a monitor', async () => {
    const user = await call<{ apiKey: string }>('POST', '/v1/users', undefined, {
      email: 'e2e@example.com',
    });
    expect(user.status).toBe(201);
    key = user.body.apiKey;
    const channel = (
      url: string,
      name: string,
    ): Promise<{ status: number; body: { id: string } }> =>
      call('POST', '/v1/channels', key, {
        name,
        kind: 'webhook',
        config: { url, signingSecret: SECRET },
      });
    goodChannel = (await channel(good.url, 'on-call')).body.id;
    failingChannel = (await channel(failing.url, 'broken')).body.id;
    const monitor = await call<{ id: string }>('POST', '/v1/monitors', key, {
      name: 'checkout',
      url: target.url,
      failureThreshold: 2,
      recoveryThreshold: 1,
      channels: [{ channelId: goodChannel }, { channelId: failingChannel }],
    });
    expect(monitor.status).toBe(201);
    monitorId = monitor.body.id;
    // BullMQ runs a new schedule's first tick at once: wait for it on the healthy target, or it
    // races with the outage below (the first version of this test was flaky exactly here).
    await eventually(async () => {
      const view = await call<{ health: { state: string } }>(
        'GET',
        `/v1/monitors/${monitorId}`,
        key,
      );
      return view.body.health.state === 'OK';
    });
    expect(target.hits).toBeGreaterThanOrEqual(1);
  });

  it('an outage opens and escalates an incident; signed webhooks reach the receiver', async () => {
    target.status = 500;
    const states: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const check = await call<{ health: { state: string } }>(
        'POST',
        `/v1/monitors/${monitorId}/checks`,
        key,
      );
      states.push(check.body.health.state);
    }
    expect(states).toEqual(['DEGRADED', 'DOWN']);

    const hooks = await eventually(() => (good.received.length >= 2 ? good.received : undefined));
    const kinds = hooks.map((h) => (JSON.parse(h.body) as { event: { kind: string } }).event.kind);
    expect(kinds).toEqual(['opened', 'escalated']);
    expect(hooks.every((h) => h.signatureValid)).toBe(true);
    expect(new Set(hooks.map((h) => h.headers['idempotency-key'])).size).toBe(2); // one key per event
    expect(JSON.parse(defined(hooks[0]).body)).toMatchObject({
      monitor: { id: monitorId, name: 'checkout' },
    });
  });

  it('recovery resolves the incident and is delivered too', async () => {
    target.status = 200;
    const check = await call<{ health: { state: string } }>(
      'POST',
      `/v1/monitors/${monitorId}/checks`,
      key,
    );
    expect(check.body.health.state).toBe('OK');
    await eventually(() => good.received.length >= 3);
    expect(
      (JSON.parse(defined(good.received[2]).body) as { event: { kind: string; severity: string } })
        .event,
    ).toMatchObject({
      kind: 'resolved',
      severity: 'down',
    });
    const open = await call<{ items: unknown[] }>('GET', '/v1/incidents?status=open', key);
    expect(open.body.items).toEqual([]);
  });

  it('a channel that keeps failing goes dead after maxAttempts; a manual retry continues the journal', async () => {
    const dead = await eventually(async () => {
      const list = await call<{ items: Delivery[] }>('GET', '/v1/deliveries?status=dead', key);
      return list.body.items.length >= 3 ? list.body.items : undefined;
    });
    expect(dead.every((d) => d.channelId === failingChannel)).toBe(true);

    const retried = await call<Delivery>(
      'POST',
      `/v1/deliveries/${defined(dead[0]).id}/retry`,
      key,
    );
    expect(retried.status).toBe(200);
    expect(retried.body.status).toBe('pending');
    const again = await call<Delivery>('POST', `/v1/deliveries/${defined(dead[1]).id}/retry`, key);
    expect(again.status).toBe(200);
    const notDead = await call('POST', `/v1/deliveries/${defined(dead[0]).id}/retry`, key);
    expect([200, 409]).toContain(notDead.status); // 409 unless it has already died again

    const incidents = await call<{ items: { id: string }[] }>(
      'GET',
      `/v1/incidents?monitorId=${monitorId}`,
      key,
    );
    const incidentId = defined(incidents.body.items[0]).id;
    const journal = await eventually(async () => {
      const details = await call<{ deliveries: Delivery[] }>(
        'GET',
        `/v1/incidents/${incidentId}`,
        key,
      );
      const retriedDelivery = details.body.deliveries.find((d) => d.id === defined(dead[0]).id);
      return retriedDelivery?.status === 'dead' && (retriedDelivery.journal?.length ?? 0) >= 6
        ? retriedDelivery.journal
        : undefined;
    });
    expect(journal.map((a) => a.attemptNo)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('every log line of both processes carries a bpId (NFR-05)', () => {
    const byProcess = { api: 0, worker: 0 };
    for (const { process: name, line } of logs) {
      expect(line, `${name}: ${JSON.stringify(line)}`).toHaveProperty('bpId');
      byProcess[name as keyof typeof byProcess] += 1;
    }
    expect(byProcess.api).toBeGreaterThan(10);
    expect(byProcess.worker).toBeGreaterThan(10);
    const deliveries = logs.filter(
      (l) => l.process === 'worker' && l.line['job'] === 'deliver-due',
    );
    expect(deliveries.length).toBeGreaterThan(0);
  });
});
