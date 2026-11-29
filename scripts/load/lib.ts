/**
 * Building blocks of the load harness (lab 5): a closed-loop HTTP load generator with exact
 * percentiles, statistics across repeated runs, child processes of the *built* app with their
 * perf samples, and fake target / webhook receiver servers.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';

import { Pool } from 'undici';

// ---------------------------------------------------------------- statistics

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank] ?? Number.NaN;
}

export interface Summary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  mean: number;
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, v) => sum + v, 0) / Math.max(1, sorted.length);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? Number.NaN,
    mean,
  };
}

/** Mean ± sample standard deviation and the range across repeated runs. */
export interface Spread {
  mean: number;
  sd: number;
  min: number;
  max: number;
}

export function spread(values: readonly number[]): Spread {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance =
    values.length < 2
      ? 0
      : values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1);
  return { mean, sd: Math.sqrt(variance), min: Math.min(...values), max: Math.max(...values) };
}

export function fmt(s: Spread, digits = 1): string {
  return `${s.mean.toFixed(digits)} ± ${s.sd.toFixed(digits)} [${s.min.toFixed(digits)}–${s.max.toFixed(digits)}]`;
}

// ---------------------------------------------------------------- load generator

export interface RequestSpec {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: unknown;
  /** Groups latencies per endpoint in the report. */
  label?: string;
}

export interface LoadResult {
  requests: number;
  errors: number;
  statuses: Record<string, number>;
  rps: number;
  latency: Summary;
  byLabel: Record<string, Summary & { bytes: number }>;
}

/**
 * Closed loop: `concurrency` virtual users, each sending the next request as soon as the
 * previous one finished, for `durationMs`. Latency is measured per request with hrtime.
 */
export async function runLoad(
  baseUrl: string,
  options: { concurrency: number; durationMs: number; headers?: Record<string, string> },
  next: () => RequestSpec,
): Promise<LoadResult> {
  const pool = new Pool(baseUrl, { connections: options.concurrency, pipelining: 1 });
  const latencies: number[] = [];
  const labelled = new Map<string, { latencies: number[]; bytes: number }>();
  const statuses: Record<string, number> = {};
  let errors = 0;
  const deadline = performance.now() + options.durationMs;
  const startedAt = performance.now();
  const user = async (): Promise<void> => {
    while (performance.now() < deadline) {
      const spec = next();
      const t0 = performance.now();
      try {
        const response = await pool.request({
          method: spec.method,
          path: spec.path,
          headers: {
            ...(options.headers ?? {}),
            ...(spec.body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(spec.body === undefined ? {} : { body: JSON.stringify(spec.body) }),
        });
        const bytes = (await response.body.arrayBuffer()).byteLength;
        const ms = performance.now() - t0;
        latencies.push(ms);
        const entry = labelled.get(spec.label ?? spec.method) ?? { latencies: [], bytes: 0 };
        entry.latencies.push(ms);
        entry.bytes = bytes;
        labelled.set(spec.label ?? spec.method, entry);
        statuses[String(response.statusCode)] = (statuses[String(response.statusCode)] ?? 0) + 1;
        if (response.statusCode >= 500) errors += 1;
      } catch {
        errors += 1;
        statuses['network'] = (statuses['network'] ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency }, user));
  const elapsedS = (performance.now() - startedAt) / 1000;
  await pool.close();
  return {
    requests: latencies.length,
    errors,
    statuses,
    rps: latencies.length / elapsedS,
    latency: summarize(latencies),
    byLabel: Object.fromEntries(
      [...labelled].map(([label, entry]) => [
        label,
        { ...summarize(entry.latencies), bytes: entry.bytes },
      ]),
    ),
  };
}

// ---------------------------------------------------------------- app processes

export interface PerfSample {
  cpuCores: number;
  elu: number;
  loopDelayP99Ms: number;
  rssMb: number;
  heapUsedMb: number;
}

export interface AppProcess {
  name: string;
  child: ChildProcess;
  samples: PerfSample[];
  stop(): Promise<void>;
}

/** Starts a built entry point and resolves when `ready` matches a stdout line. */
export function startApp(
  name: string,
  entry: string,
  env: NodeJS.ProcessEnv,
  ready: RegExp,
  nodeArgs: string[] = [],
): Promise<AppProcess & { readyMatch: string }> {
  const child = spawn(process.execPath, [...nodeArgs, entry], {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const samples: PerfSample[] = [];
  const stderr: string[] = [];
  // LOAD_TRACE=1 keeps every log line of the process (pino JSON) for a timeline of the run.
  const trace =
    process.env['LOAD_TRACE'] === '1' ? createWriteStream(`reports/load/${name}.log`) : null;
  const { stdout, stderr: errors } = child;
  if (!stdout || !errors) throw new Error('child has no stdio');
  errors.on('data', (chunk: Buffer) => stderr.push(chunk.toString()));
  let stopping = false;
  child.once('exit', (code, signal) => {
    // A process that dies under load is a finding, not noise: say how, with its last stderr.
    if (!stopping)
      console.error(
        `\n${name} exited unexpectedly: code ${String(code)}, signal ${String(signal)}\n${stderr.join('').slice(-4000)}`,
      );
  });
  return new Promise((resolve, reject) => {
    createInterface({ input: stdout }).on('line', (line) => {
      trace?.write(`${line}\n`);
      if (line.includes('"perf sample"')) {
        samples.push((JSON.parse(line) as { perf: PerfSample }).perf);
        return;
      }
      const match = ready.exec(line);
      if (match) {
        resolve({
          name,
          child,
          samples,
          readyMatch: match[1] ?? '',
          stop: () =>
            new Promise((done) => {
              stopping = true;
              const force = setTimeout(() => child.kill(), 15_000);
              child.once('exit', () => {
                clearTimeout(force);
                done();
              });
              child.send('shutdown');
            }),
        });
      }
    });
    child.once('exit', (code) => {
      reject(new Error(`${name} exited with ${String(code)}: ${stderr.join('').slice(-2000)}`));
    });
  });
}

// ---------------------------------------------------------------- fake servers

export interface FakeServer {
  url: string;
  hits: number;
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

/** A monitored endpoint: answers `status` after `latencyMs`. */
export async function fakeTarget(state: {
  status: number;
  latencyMs: number;
}): Promise<FakeServer> {
  const fake = { hits: 0 };
  const server = createServer((_req, res) => {
    fake.hits += 1;
    setTimeout(() => res.writeHead(state.status).end(), state.latencyMs);
  });
  const url = await listen(server);
  return Object.assign(fake, { url, close: closer(server) });
}

export interface Receipt {
  path: string;
  receivedAt: number;
  occurredAt: number;
  eventId: string;
}

/** A webhook receiver: records arrival vs the event time; `/slow` paths answer after `slowMs`. */
export async function fakeReceiver(slowMs: number): Promise<FakeServer & { receipts: Receipt[] }> {
  const fake = { hits: 0, receipts: [] as Receipt[] };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      fake.hits += 1;
      const event = (JSON.parse(body) as { event: { id: string; occurredAt: string } }).event;
      fake.receipts.push({
        path: req.url ?? '',
        receivedAt: Date.now(),
        occurredAt: Date.parse(event.occurredAt),
        eventId: event.id,
      });
      setTimeout(() => res.writeHead(204).end(), (req.url ?? '').startsWith('/slow') ? slowMs : 5);
    });
  });
  const url = await listen(server);
  return Object.assign(fake, { url, close: closer(server) });
}
