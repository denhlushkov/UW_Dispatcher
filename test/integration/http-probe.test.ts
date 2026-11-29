import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHttpProbe } from '../../src/modules/probes/index.js';
import { createOutboundFetch } from '../../src/platform/net/outbound-http.js';
import { fakeTarget, type FakeTarget } from '../support/http.js';

/** FR-03/FR-04 against real sockets: what the network actually reports for each failure kind. */
let target: FakeTarget;

beforeAll(async () => {
  target = await fakeTarget();
});

afterAll(async () => {
  await target.close();
});

const httpProbe = createHttpProbe(createOutboundFetch({ allowPrivateNetworks: true }));
const guarded = createHttpProbe(createOutboundFetch({ allowPrivateNetworks: false }));

const probe = (url: string, timeoutMs = 1000): ReturnType<typeof httpProbe> =>
  httpProbe({ url, method: 'GET', expectedStatus: [200], timeoutMs });

describe('httpProbe', () => {
  it('reports the status and a latency for a response', async () => {
    target.status = 503;
    target.delayMs = 0;
    const observation = await probe(target.url);
    expect(observation).toMatchObject({ kind: 'response', status: 503 });
    expect(observation.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('a response slower than timeoutMs is a TIMEOUT, and the wait is bounded', async () => {
    target.status = 200;
    target.delayMs = 1500;
    const startedAt = Date.now();
    expect(await probe(target.url, 300)).toMatchObject({ kind: 'error', errorCode: 'TIMEOUT' });
    expect(Date.now() - startedAt).toBeLessThan(1200);
    target.delayMs = 0;
  });

  it('a refused port is CONNECTION', async () => {
    expect(await probe('http://127.0.0.1:59999/')).toMatchObject({
      kind: 'error',
      errorCode: 'CONNECTION',
    });
  });

  it('an unresolvable host is DNS', async () => {
    expect(await probe('http://uw-dispatcher-does-not-exist.invalid/')).toMatchObject({
      kind: 'error',
      errorCode: 'DNS',
    });
  });

  it('a redirect is a response (3xx), not followed', async () => {
    target.status = 301;
    expect(await probe(target.url)).toMatchObject({ kind: 'response', status: 301 });
    target.status = 200;
  });

  it('SSRF guard: a loopback IP literal is BLOCKED without connecting', async () => {
    const before = target.hits;
    const observation = await guarded({
      url: target.url,
      method: 'GET',
      expectedStatus: [200],
      timeoutMs: 1000,
    });
    expect(observation).toMatchObject({ kind: 'error', errorCode: 'BLOCKED' });
    expect(target.hits).toBe(before);
  });

  it('SSRF guard: a hostname resolving to loopback (DNS) is BLOCKED too', async () => {
    const url = target.url.replace('127.0.0.1', 'localhost');
    const observation = await guarded({
      url,
      method: 'GET',
      expectedStatus: [200],
      timeoutMs: 1000,
    });
    expect(observation).toMatchObject({ kind: 'error', errorCode: 'BLOCKED' });
  });
});
