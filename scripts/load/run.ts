/**
 * `make load` / `npm run load` (lab 5): the load scenarios of spec §5 against the *built* api and
 * worker on a fresh PostgreSQL database and Redis prefix, repeated LOAD_RUNS times.
 * `make profile` (PROFILE=1) records V8 CPU profiles of both processes on top.
 * Results: printed tables + reports/load/<date>-<sha>.json, tagged with the SHA from /version.
 * LOAD_APP_DIR measures another checkout (e.g. a git worktree of the baseline commit, built).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import postgres from 'postgres';

import { Database } from '../../src/platform/db/database.js';
import { buildIndexes, migrateSchema, runDataMigrations } from '../../src/platform/db/migrate.js';
import { createLogger } from '../../src/platform/logger.js';
import {
  fakeReceiver,
  fakeTarget,
  fmt,
  runLoad,
  spread,
  startApp,
  summarize,
  type AppProcess,
  type LoadResult,
  type PerfSample,
  type RequestSpec,
  type Summary,
} from './lib.js';
import { summarizeProfile } from './profile-summary.js';

const RUNS = Number(process.env['LOAD_RUNS'] ?? 5);
const DURATION_MS = Number(process.env['LOAD_DURATION_S'] ?? 8) * 1000;
const CONCURRENCY = Number(process.env['LOAD_CONCURRENCY'] ?? 32);
const MONITORS = Number(process.env['LOAD_MONITORS'] ?? 200);
const STORM = Number(process.env['LOAD_STORM'] ?? 300);
// The slow channel answers after this long; stay below the senders' 10 s timeout.
const SLOW_MS = Number(process.env['LOAD_SLOW_MS'] ?? 3000);
// Flags work where env prefixes do not (npm scripts on Windows): --profile, --scenarios=LS-01,LS-04.
function flag(name: string): string | undefined {
  const arg = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (arg === undefined) return undefined;
  return arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : '1';
}
const PROFILE = (flag('profile') ?? process.env['PROFILE']) === '1';
const SCENARIOS = new Set(
  (flag('scenarios') ?? process.env['SCENARIOS'] ?? 'LS-01,LS-02,LS-03,LS-04').split(','),
);
const ADMIN_URL = process.env['LOAD_PG_ADMIN_URL'] ?? 'postgres://uw:uw@127.0.0.1:55432/postgres';
const REDIS_URL = process.env['LOAD_REDIS_URL'] ?? 'redis://127.0.0.1:56379';
const APP_DIR = process.env['LOAD_APP_DIR'] ?? '.';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const runId = Date.now().toString(36);
const dbName = `uw_load_${runId}`;

interface ApiClient {
  base: string;
  key: string;
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

/** A string field of a JSON response; the harness stops on an unexpected shape. */
function field(response: { status: number; body: unknown }, name: string): string {
  const value = (response.body as Record<string, unknown> | null)?.[name];
  if (typeof value !== 'string')
    throw new Error(`response ${String(response.status)} has no string "${name}"`);
  return value;
}

function client(base: string, key = ''): ApiClient {
  return {
    base,
    key,
    async call(method: string, path: string, body?: unknown) {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: (text ? JSON.parse(text) : null) as unknown };
    },
  };
}

async function inBatches<T>(
  items: readonly T[],
  size: number,
  fn: (item: T) => Promise<unknown>,
): Promise<void> {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(fn));
}

function perfOf(
  app: AppProcess,
  from: number,
  to: number,
): { cpuCores: number; elu: number; loopDelayP99Ms: number; rssMb: number } {
  const window: PerfSample[] = app.samples.slice(from, to);
  const avg = (pick: (s: PerfSample) => number): number =>
    window.reduce((sum, s) => sum + pick(s), 0) / Math.max(1, window.length);
  return {
    cpuCores: avg((s) => s.cpuCores),
    elu: avg((s) => s.elu),
    loopDelayP99Ms: Math.max(0, ...window.map((s) => s.loopDelayP99Ms)),
    rssMb: Math.max(0, ...window.map((s) => s.rssMb)),
  };
}

/** Connections of the test database by state, sampled during a run: are we waiting on PostgreSQL? */
function samplePg(sql: postgres.Sql): {
  stop(): { active: number; idle: number; waitingOnLock: number };
} {
  const samples: { active: number; idle: number; lock: number }[] = [];
  const timer = setInterval(() => {
    void sql<{ active: number; idle: number; lock: number }[]>`
      select count(*) filter (where state = 'active')::int as active,
             count(*) filter (where state like 'idle%')::int as idle,
             count(*) filter (where wait_event_type = 'Lock')::int as lock
      from pg_stat_activity where datname = ${dbName} and pid <> pg_backend_pid()`.then((rows) => {
      if (rows[0]) samples.push(rows[0]);
    });
  }, 250);
  return {
    stop() {
      clearInterval(timer);
      const avg = (pick: (s: { active: number; idle: number; lock: number }) => number): number =>
        samples.reduce((sum, s) => sum + pick(s), 0) / Math.max(1, samples.length);
      return {
        active: avg((s) => s.active),
        idle: avg((s) => s.idle),
        waitingOnLock: avg((s) => s.lock),
      };
    },
  };
}

interface ScenarioReport {
  id: string;
  title: string;
  runs: LoadResult[];
  perf: { api: ReturnType<typeof perfOf>[]; worker: ReturnType<typeof perfOf>[] };
  pg: ReturnType<ReturnType<typeof samplePg>['stop']>[];
  extra?: Record<string, unknown>;
}

async function repeat(
  id: string,
  title: string,
  api: AppProcess,
  worker: AppProcess,
  pg: postgres.Sql,
  headers: Record<string, string>,
  base: string,
  next: () => RequestSpec,
): Promise<ScenarioReport> {
  const report: ScenarioReport = { id, title, runs: [], perf: { api: [], worker: [] }, pg: [] };
  for (let run = 1; run <= RUNS; run += 1) {
    const [apiFrom, workerFrom] = [api.samples.length, worker.samples.length];
    const pgSampler = samplePg(pg);
    const result = await runLoad(
      base,
      { concurrency: CONCURRENCY, durationMs: DURATION_MS, headers },
      next,
    );
    report.pg.push(pgSampler.stop());
    report.perf.api.push(perfOf(api, apiFrom, api.samples.length));
    report.perf.worker.push(perfOf(worker, workerFrom, worker.samples.length));
    report.runs.push(result);
    process.stdout.write(
      `${id} run ${String(run)}/${String(RUNS)}: ${result.rps.toFixed(0)} req/s, p50 ${result.latency.p50.toFixed(1)} p95 ${result.latency.p95.toFixed(1)} p99 ${result.latency.p99.toFixed(1)} ms, errors ${String(result.errors)}\n`,
    );
  }
  return report;
}

function print(report: ScenarioReport): void {
  const s = (pick: (r: LoadResult) => number): string => fmt(spread(report.runs.map(pick)));
  const p = (
    pick: (x: ReturnType<typeof perfOf>) => number,
    list: ReturnType<typeof perfOf>[],
  ): string => fmt(spread(list.map(pick)), 2);
  console.log(
    `\n### ${report.id} — ${report.title} (${String(RUNS)} runs × ${String(DURATION_MS / 1000)} s, ${String(CONCURRENCY)} users)`,
  );
  console.log(`| metric | mean ± sd [min–max] |\n| --- | --- |`);
  console.log(`| throughput, req/s | ${s((r) => r.rps)} |`);
  console.log(`| p50, ms | ${s((r) => r.latency.p50)} |`);
  console.log(`| p95, ms | ${s((r) => r.latency.p95)} |`);
  console.log(`| p99, ms | ${s((r) => r.latency.p99)} |`);
  console.log(`| errors (5xx/network) per run | ${s((r) => r.errors)} |`);
  console.log(`| api CPU, cores | ${p((x) => x.cpuCores, report.perf.api)} |`);
  console.log(`| api event-loop utilisation | ${p((x) => x.elu, report.perf.api)} |`);
  console.log(`| api event-loop delay p99, ms | ${p((x) => x.loopDelayP99Ms, report.perf.api)} |`);
  console.log(`| api RSS, MB | ${p((x) => x.rssMb, report.perf.api)} |`);
  console.log(`| worker CPU, cores | ${p((x) => x.cpuCores, report.perf.worker)} |`);
  console.log(
    `| PostgreSQL connections active / idle (avg) | ${fmt(spread(report.pg.map((x) => x.active)), 2)} / ${fmt(spread(report.pg.map((x) => x.idle)), 2)} |`,
  );
  console.log(`| statuses (last run) | ${JSON.stringify(report.runs.at(-1)?.statuses ?? {})} |`);
  const labels = Object.keys(report.runs[0]?.byLabel ?? {});
  if (labels.length > 1) {
    console.log(
      '\n| endpoint | p50, ms | p95, ms | p99, ms | response, KB |\n| --- | --- | --- | --- | --- |',
    );
    for (const label of labels) {
      const of = (pick: (s: Summary & { bytes: number }) => number): string =>
        fmt(
          spread(
            report.runs.map((r) => {
              const s = r.byLabel[label];
              return s ? pick(s) : Number.NaN;
            }),
          ),
        );
      console.log(
        `| ${label} | ${of((s) => s.p50)} | ${of((s) => s.p95)} | ${of((s) => s.p99)} | ${of((s) => s.bytes / 1024)} |`,
      );
    }
  }
}

/** A performance budget of spec §2 (NFR-12, NFR-13); the run fails when the mean exceeds it. */
interface Budget {
  id: string;
  what: string;
  value: number;
  limit: number;
}

async function main(): Promise<void> {
  const budgets: Budget[] = [];
  // ---- isolated environment: a database and a Redis prefix of this run only
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`create database ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const db = await Database.connect(url.toString(), 2, logger);
  await migrateSchema(db, join(APP_DIR, 'migrations'), logger, {
    lockTimeoutMs: 5000,
    statementTimeoutMs: 60_000,
  });
  await buildIndexes(db, join(APP_DIR, 'migrations'), logger);
  await runDataMigrations(db, join(APP_DIR, 'migrations'), logger);
  await db.close();
  const pg = postgres(url.toString(), { max: 1, onnotice: () => undefined });

  const healthy = await fakeTarget({ status: 200, latencyMs: 20 });
  const failingState = { status: 500, latencyMs: 20 };
  const failing = await fakeTarget(failingState);
  const receiver = await fakeReceiver(SLOW_MS);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    OUTBOUND_ALLOW_PRIVATE: 'true', // targets of the harness live on 127.0.0.1
    LOG_LEVEL: 'info',
    STORAGE: 'postgres',
    DATABASE_URL: url.toString(),
    REDIS_URL,
    QUEUE_PREFIX: `uwload-${runId}`,
    HTTP_PORT: '0',
    SEED_DEMO_DATA: 'false',
    PERF_SAMPLE_MS: '500',
    // What /version reports: results are tagged with the measured commit.
    APP_GIT_SHA: execFileSync('git', ['-C', APP_DIR, 'rev-parse', 'HEAD']).toString().trim(),
  };
  mkdirSync('reports/profile', { recursive: true });
  const prof = (name: string): string[] =>
    PROFILE
      ? ['--cpu-prof', '--cpu-prof-dir=reports/profile', `--cpu-prof-name=${name}.cpuprofile`]
      : [];
  const api = await startApp(
    'api',
    join(APP_DIR, 'dist/app/api.main.js'),
    env,
    /Server listening at (http:\/\/127\.0\.0\.1:\d+)/,
    prof('api'),
  );
  const worker = await startApp(
    'worker',
    join(APP_DIR, 'dist/app/worker.main.js'),
    env,
    /"msg":"(background jobs started)"/,
    prof('worker'),
  );
  const base = api.readyMatch;
  const version = { sha: field(await client(base).call('GET', '/version'), 'sha') };

  // ---- data of a typical account
  const user = await client(base).call('POST', '/v1/users', {
    email: `load-${runId}@example.com`,
  });
  const c = client(base, field(user, 'apiKey'));
  const headers = { authorization: `Bearer ${c.key}` };
  const monitorIds: string[] = [];
  await inBatches(
    Array.from({ length: MONITORS }, (_, i) => i),
    20,
    async (i) => {
      const target = i % 5 === 0 ? failing.url : healthy.url; // 20 % of the targets are down
      const created = await c.call('POST', '/v1/monitors', {
        name: `m${String(i)}`,
        url: target,
        failureThreshold: 1,
      });
      monitorIds.push(field(created, 'id'));
    },
  );
  await inBatches(monitorIds, 20, (id) => c.call('POST', `/v1/monitors/${id}/checks`));
  const pick = (): string => monitorIds[Math.floor(Math.random() * monitorIds.length)] ?? '';
  const reports: ScenarioReport[] = [];

  if (SCENARIOS.has('LS-01')) {
    reports.push(
      await repeat(
        'LS-01',
        'reading the account (dashboard)',
        api,
        worker,
        pg,
        headers,
        base,
        () => {
          const r = Math.random();
          if (r < 0.6) return { method: 'GET', path: '/v1/monitors', label: 'GET /v1/monitors' };
          if (r < 0.85) {
            return { method: 'GET', path: '/v1/incidents?limit=50', label: 'GET /v1/incidents' };
          }
          return {
            method: 'GET',
            path: `/v1/monitors/${pick()}/stats`,
            label: 'GET /v1/monitors/:id/stats',
          };
        },
      ),
    );
  }
  if (SCENARIOS.has('LS-02')) {
    let flip = 0;
    reports.push(
      await repeat(
        'LS-02',
        'changing configuration (pause / resume)',
        api,
        worker,
        pg,
        headers,
        base,
        () => {
          flip += 1;
          return {
            method: 'POST',
            path: `/v1/monitors/${pick()}/${flip % 2 === 0 ? 'pause' : 'resume'}`,
          };
        },
      ),
    );
    await inBatches(monitorIds, 20, (id) => c.call('POST', `/v1/monitors/${id}/resume`));
  }
  if (SCENARIOS.has('LS-03')) {
    reports.push(
      await repeat(
        'LS-03',
        'checks: probe + state machine + outbox (check now)',
        api,
        worker,
        pg,
        headers,
        base,
        () => ({
          method: 'POST',
          path: `/v1/monitors/${pick()}/checks`,
        }),
      ),
    );
  }

  let storm: Record<string, unknown> | undefined;
  if (SCENARIOS.has('LS-04')) {
    // An outage of STORM endpoints at once: every one opens an incident; 10 % of the channels are slow.
    const fast = await c.call('POST', '/v1/channels', {
      name: 'fast',
      kind: 'webhook',
      config: { url: `${receiver.url}/fast`, signingSecret: 'load-signing-secret-1' },
    });
    const slow = await c.call('POST', '/v1/channels', {
      name: 'slow',
      kind: 'webhook',
      config: { url: `${receiver.url}/slow`, signingSecret: 'load-signing-secret-1' },
    });
    const runs: {
      lag: ReturnType<typeof summarize>;
      fastLag: ReturnType<typeof summarize>;
      slowLag: ReturnType<typeof summarize>;
      drainS: number;
      /** The worker during the storm: busy (CPU) or waiting on receivers and the database? */
      worker: ReturnType<typeof perfOf>;
      delivered: number;
    }[] = [];
    for (let run = 1; run <= Math.min(RUNS, 3); run += 1) {
      const ids: string[] = [];
      await inBatches(
        Array.from({ length: STORM }, (_, i) => i),
        25,
        async (i) => {
          const channelId = field(i % 10 === 0 ? slow : fast, 'id');
          const created = await c.call('POST', '/v1/monitors', {
            name: `storm${String(run)}-${String(i)}`,
            url: failing.url,
            failureThreshold: 1,
            channels: [{ channelId }],
          });
          ids.push(field(created, 'id'));
        },
      );
      receiver.receipts.length = 0;
      const workerFrom = worker.samples.length;
      const t0 = Date.now();
      await inBatches(ids, CONCURRENCY, (id) => c.call('POST', `/v1/monitors/${id}/checks`));
      const deadline = Date.now() + 180_000;
      while (receiver.receipts.length < STORM && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 100));
      const drainS = (Date.now() - t0) / 1000;
      const lag = (filter: (path: string) => boolean): ReturnType<typeof summarize> =>
        summarize(
          receiver.receipts
            .filter((x) => filter(x.path))
            .map((x) => (x.receivedAt - x.occurredAt) / 1000),
        );
      runs.push({
        lag: lag(() => true),
        fastLag: lag((p) => p.startsWith('/fast')),
        slowLag: lag((p) => p.startsWith('/slow')),
        drainS,
        worker: perfOf(worker, workerFrom, worker.samples.length),
        delivered: receiver.receipts.length,
      });
      console.log(
        `LS-04 run ${String(run)}: delivered ${String(receiver.receipts.length)}/${String(STORM)} in ${drainS.toFixed(1)} s; event→receiver p50 ${runs.at(-1)?.lag.p50.toFixed(2)} p95 ${runs.at(-1)?.lag.p95.toFixed(2)} p99 ${runs.at(-1)?.lag.p99.toFixed(2)} s (fast p95 ${runs.at(-1)?.fastLag.p95.toFixed(2)} s)`,
      );
      await inBatches(ids, 25, (id) => c.call('DELETE', `/v1/monitors/${id}`));
    }
    storm = { runs };
    budgets.push(
      {
        id: 'NFR-12',
        what: 'LS-04 event → receiver p95, s',
        value: spread(runs.map((r) => r.lag.p95)).mean,
        limit: 6,
      },
      {
        id: 'NFR-12',
        what: 'LS-04 deliveries lost (storm − delivered, worst run)',
        value: Math.max(...runs.map((r) => STORM - r.delivered)),
        limit: 0,
      },
    );
    const sp = (pick: (r: (typeof runs)[number]) => number): string =>
      fmt(spread(runs.map(pick)), 2);
    console.log(
      `\n### LS-04 — incident storm: ${String(STORM)} monitors down at once, 10 % slow channel (${String(SLOW_MS / 1000)} s) (${String(runs.length)} runs)`,
    );
    console.log(`| metric | mean ± sd [min–max] |\n| --- | --- |`);
    console.log(`| all delivered after, s | ${sp((r) => r.drainS)} |`);
    console.log(`| event → receiver p50, s | ${sp((r) => r.lag.p50)} |`);
    console.log(`| event → receiver p95, s | ${sp((r) => r.lag.p95)} |`);
    console.log(`| event → receiver p99, s | ${sp((r) => r.lag.p99)} |`);
    console.log(`| fast channel only p95, s | ${sp((r) => r.fastLag.p95)} |`);
    console.log(`| fast channel only p99, s | ${sp((r) => r.fastLag.p99)} |`);
    console.log(`| worker CPU during the storm, cores | ${sp((r) => r.worker.cpuCores)} |`);
    console.log(`| worker event-loop utilisation | ${sp((r) => r.worker.elu)} |`);
    console.log(`| worker RSS, MB | ${sp((r) => r.worker.rssMb)} |`);
  }

  console.log(
    `\nmeasured build: ${version.sha} · ${String(MONITORS)} monitors · node ${process.version}`,
  );
  for (const report of reports) print(report);

  const ls01 = reports.find((r) => r.id === 'LS-01');
  if (ls01) {
    budgets.push(
      {
        id: 'NFR-13',
        what: 'LS-01 p95, ms',
        value: spread(ls01.runs.map((r) => r.latency.p95)).mean,
        limit: 150,
      },
      {
        id: 'NFR-13',
        what: 'LS-01 errors (5xx / network), all runs',
        value: ls01.runs.reduce((sum, r) => sum + r.errors, 0),
        limit: 0,
      },
    );
  }
  const failed = budgets.filter((b) => b.value > b.limit);
  console.log(
    '\n### Budgets (spec NFR-12, NFR-13)\n| id | budget | measured | limit | |\n| --- | --- | --- | --- | --- |',
  );
  for (const b of budgets)
    console.log(
      `| ${b.id} | ${b.what} | ${b.value.toFixed(2)} | ${String(b.limit)} | ${b.value > b.limit ? 'FAILED' : 'ok'} |`,
    );
  if (failed.length > 0) process.exitCode = 1;

  mkdirSync('reports/load', { recursive: true });
  const file = `reports/load/${new Date().toISOString().slice(0, 10)}-${version.sha.slice(0, 7)}.json`;
  writeFileSync(
    file,
    JSON.stringify(
      {
        sha: version.sha,
        runs: RUNS,
        durationMs: DURATION_MS,
        concurrency: CONCURRENCY,
        monitors: MONITORS,
        reports,
        storm,
        budgets,
      },
      null,
      2,
    ),
  );
  console.log(`\nraw results: ${file}`);

  await Promise.all([api.stop(), worker.stop()]);
  if (PROFILE) {
    // The profiles are written on exit; they cover the whole run (all scenarios).
    for (const name of ['api', 'worker'])
      console.log(`
### CPU profile: ${name}
${summarizeProfile(`reports/profile/${name}.cpuprofile`)}`);
  }
  await Promise.all([healthy.close(), failing.close(), receiver.close()]);
  await pg.end();
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.end();
  failingState.status = 500;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
