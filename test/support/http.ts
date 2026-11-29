import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A target endpoint whose status (and delay) the test controls. */
export interface FakeTarget {
  url: string;
  status: number;
  delayMs: number;
  hits: number;
  close(): Promise<void>;
}

export interface ReceivedWebhook {
  headers: IncomingHttpHeaders;
  body: string;
  /** The receiver's own verification of X-UW-Signature, as a real consumer would do it. */
  signatureValid: boolean;
  respondedWith: number;
}

/** A webhook consumer: verifies signatures, records deliveries, answers with scripted statuses. */
export interface FakeReceiver {
  url: string;
  received: ReceivedWebhook[];
  /** Statuses for the next requests, then 204. */
  script: number[];
  close(): Promise<void>;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`);
    });
  });
}

function closer(server: Server): () => Promise<void> {
  return () =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => {
        resolve();
      });
    });
}

export async function fakeTarget(): Promise<FakeTarget> {
  const target = { status: 200, delayMs: 0, hits: 0 };
  const server = createServer((_req, res) => {
    target.hits += 1;
    setTimeout(() => res.writeHead(target.status).end(), target.delayMs);
  });
  const url = await listen(server);
  return Object.assign(target, { url: `${url}/health`, close: closer(server) });
}

export function verifySignature(
  secret: string,
  headers: IncomingHttpHeaders,
  body: string,
): boolean {
  const timestamp = headers['x-uw-timestamp'];
  const signature = headers['x-uw-signature'];
  if (typeof timestamp !== 'string' || typeof signature !== 'string') return false;
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
  return (
    expected.length === signature.length &&
    timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  );
}

export async function fakeReceiver(secret: string): Promise<FakeReceiver> {
  const receiver: { received: ReceivedWebhook[]; script: number[] } = { received: [], script: [] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const status = receiver.script.shift() ?? 204;
      receiver.received.push({
        headers: req.headers,
        body,
        signatureValid: verifySignature(secret, req.headers, body),
        respondedWith: status,
      });
      res.writeHead(status).end();
    });
  });
  const url = await listen(server);
  return Object.assign(receiver, { url: `${url}/hooks/uw`, close: closer(server) });
}

/** Polls until `check` returns a value (not undefined/false) or the timeout expires. */
export async function eventually<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`condition not met within ${String(timeoutMs)} ms`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
