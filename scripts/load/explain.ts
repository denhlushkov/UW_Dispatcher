/**
 * `make explain` (lab 5): EXPLAIN (ANALYZE, BUFFERS) of the key queries of spec §4.4 on a fresh
 * database seeded with realistic volumes — 2 000 monitors (one account owns 1 000), 7 days of
 * check results every 10 min (~2 M rows in daily partitions), incidents, events, deliveries.
 * Prints the plan shape (scans, indexes, rows) and the timings; raw plans go to reports/load/.
 */
import { mkdirSync, writeFileSync } from 'node:fs';

import postgres from 'postgres';

import { Database } from '../../src/platform/db/database.js';
import { buildIndexes, migrateSchema, runDataMigrations } from '../../src/platform/db/migrate.js';
import { createLogger } from '../../src/platform/logger.js';

const ADMIN_URL = process.env['LOAD_PG_ADMIN_URL'] ?? 'postgres://uw:uw@127.0.0.1:55432/postgres';
const MONITORS = Number(process.env['EXPLAIN_MONITORS'] ?? 2000);
const DAYS = Number(process.env['EXPLAIN_DAYS'] ?? 7);
const dbName = `uw_explain_${Date.now().toString(36)}`;

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

function walk(node: PlanNode, out: string[] = []): string[] {
  const where = node['Index Name'] ?? node['Relation Name'];
  if (/Scan|Join|Sort|Aggregate|Limit/.test(node['Node Type'])) {
    const removed = node['Rows Removed by Filter']
      ? `, removed ${String(node['Rows Removed by Filter'])}`
      : '';
    out.push(
      `${node['Node Type']}${where ? ` ${where}` : ''} (rows ${String(node['Actual Rows'] * node['Actual Loops'])}${removed})`,
    );
  }
  for (const child of node.Plans ?? []) walk(child, out);
  return out;
}

async function main(): Promise<void> {
  const admin = postgres(ADMIN_URL, { max: 1, onnotice: () => undefined });
  await admin.unsafe(`create database ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
  const db = await Database.connect(url.toString(), 2, logger);
  await migrateSchema(db, 'migrations', logger, {
    lockTimeoutMs: 5000,
    statementTimeoutMs: 600_000,
  });
  await buildIndexes(db, 'migrations', logger);
  await runDataMigrations(db, 'migrations', logger);
  await db.close();
  const sql = postgres(url.toString(), { max: 1, onnotice: () => undefined });

  console.log(`seeding ${String(MONITORS)} monitors, ${String(DAYS)} days of checks…`);
  const t0 = Date.now();
  await sql`select uw_ensure_partitions(((now() at time zone 'UTC')::date - ${DAYS}::int)::date, ${DAYS + 1}::int)`;
  await sql`insert into users (email, api_key_hash) select 'u' || g || '@example.com', 'hash' || g from generate_series(1, 20) g`;
  await sql`
    insert into monitors (owner_id, name, url, method, expected_status, timeout_ms, interval_seconds,
      degraded_latency_ms, failure_threshold, recovery_threshold)
    select (select id from users where email = case when g <= ${MONITORS / 2} then 'u1@example.com' else 'u' || (2 + g % 19) || '@example.com' end),
      'm' || g, 'https://example.com/' || g, 'GET', '{200}', 5000, 60, 1000, 3, 2
    from generate_series(1, ${MONITORS}) g`;
  await sql`insert into monitor_health (monitor_id, state, last_check_at) select id, 'OK', now() from monitors`;
  await sql`
    insert into check_results (monitor_id, checked_at, outcome, latency_ms, http_status)
    select m.id, ts, case when random() < 0.05 then 'fail' when random() < 0.1 then 'slow' else 'up' end,
      (random() * 800)::int, 200
    from monitors m, generate_series(now() - make_interval(days => ${DAYS}), now(), interval '10 minutes') ts`;
  await sql`
    insert into incidents (monitor_id, status, severity, cause, opened_at, resolved_at)
    select m.id, 'resolved', 'degraded', 'TIMEOUT', ts, ts + interval '5 minutes'
    from monitors m, generate_series(now() - make_interval(days => ${DAYS}), now() - interval '1 hour', interval '6 hours') ts`;
  await sql`insert into incidents (monitor_id, status, severity, cause, opened_at) select id, 'open', 'down', 'TIMEOUT', now() - interval '10 minutes' from monitors where name like 'm%7'`;
  await sql`
    insert into incident_events (incident_id, monitor_id, kind, severity, occurred_at, dispatched_at)
    select id, monitor_id, 'opened', severity, opened_at, case when status = 'open' and random() < 0.3 then null else opened_at end from incidents`;
  await sql`
    insert into alert_channels (owner_id, name, kind, config)
    select owner_id, 'c-' || owner_id, 'webhook', jsonb_build_object('kind', 'webhook', 'url', 'https://hooks.example.com', 'signingSecret', 'xxxxxxxxxxxxxxxx')
    from (select distinct owner_id from monitors) o`;
  await sql`
    insert into deliveries (incident_event_id, channel_id, idempotency_key, status, attempts, next_attempt_at, created_at, delivered_at)
    select e.id, c.id, e.id || ':' || c.id,
      case when e.dispatched_at is null then 'pending' when random() < 0.02 then 'dead' else 'delivered' end,
      1, case when e.dispatched_at is null then now() else null end, e.occurred_at, e.dispatched_at
    from incident_events e join monitors m on m.id = e.monitor_id join alert_channels c on c.owner_id = m.owner_id`;
  await sql`analyze`;
  const [counts] = await sql<{ checks: number; incidents: number; deliveries: number }[]>`
    select (select count(*) from check_results)::int as checks, (select count(*) from incidents)::int as incidents,
      (select count(*) from deliveries)::int as deliveries`;
  console.log(`seeded in ${((Date.now() - t0) / 1000).toFixed(0)} s:`, counts);

  const [owner] = await sql<{ id: string }[]>`select id from users where email = 'u1@example.com'`;
  const ownerId = owner?.id ?? '';
  const ids = (
    await sql<{ id: string }[]>`select id from monitors where owner_id = ${ownerId}`
  ).map((r) => r.id);
  const oneMonitor = ids[0] ?? '';
  const channels = (
    await sql<{ id: string }[]>`select id from alert_channels where owner_id = ${ownerId}`
  ).map((r) => r.id);

  const queries: [string, () => postgres.PendingQuery<postgres.Row[]>][] = [
    [
      'monitors.list (1 000 of one owner)',
      () =>
        sql`explain (analyze, buffers, format json) select * from monitors where owner_id = ${ownerId} and deleted_at is null order by created_at`,
    ],
    [
      'health.of (1 000 ids)',
      () =>
        sql`explain (analyze, buffers, format json) select * from monitor_health where monitor_id = any(${ids}::uuid[])`,
    ],
    [
      'incidents.open-for (1 000 ids)',
      () =>
        sql`explain (analyze, buffers, format json) select * from incidents where monitor_id = any(${ids}::uuid[]) and status = 'open'`,
    ],
    [
      'incidents.list (1 000 ids, limit 50)',
      () =>
        sql`explain (analyze, buffers, format json) select * from incidents where monitor_id = any(${ids}::uuid[]) order by opened_at desc limit 50`,
    ],
    [
      'checks.stats (1 monitor, 24 h)',
      () =>
        sql`explain (analyze, buffers, format json) select count(*), percentile_cont(0.5) within group (order by latency_ms) from check_results where monitor_id = ${oneMonitor} and checked_at >= now() - interval '1 day' and checked_at < now()`,
    ],
    [
      'checks.stats (1 monitor, 7 days)',
      () =>
        sql`explain (analyze, buffers, format json) select count(*), percentile_cont(0.95) within group (order by latency_ms) from check_results where monitor_id = ${oneMonitor} and checked_at >= now() - make_interval(days => ${DAYS}) and checked_at < now()`,
    ],
    [
      'checks.history (1 monitor, 24 h, limit 100)',
      () =>
        sql`explain (analyze, buffers, format json) select * from check_results where monitor_id = ${oneMonitor} and checked_at >= now() - interval '1 day' order by checked_at desc limit 100`,
    ],
    [
      'outbox.pending (limit 100)',
      () =>
        sql`explain (analyze, buffers, format json) select e.*, (i.acknowledged_at is not null) from incident_events e join incidents i on i.id = e.incident_id where e.dispatched_at is null order by e.occurred_at limit 100`,
    ],
    [
      'deliveries.claim-due (select part)',
      () =>
        sql`explain (analyze, buffers, format json) select id from deliveries where (status in ('pending','retry_scheduled') and next_attempt_at <= now()) or (status = 'in_flight' and lease_until < now()) order by next_attempt_at limit 50`,
    ],
    [
      'deliveries.list (owner channels, limit 50)',
      () =>
        sql`explain (analyze, buffers, format json) select * from deliveries where channel_id = any(${channels}::uuid[]) order by created_at desc limit 50`,
    ],
    [
      'deliveries.list status=dead (limit 50)',
      () =>
        sql`explain (analyze, buffers, format json) select * from deliveries where channel_id = any(${channels}::uuid[]) and status = 'dead' order by created_at desc limit 50`,
    ],
    [
      'rollup of one day (SC-09)',
      () =>
        sql`explain (analyze, buffers, format json) select monitor_id, date_trunc('hour', checked_at), count(*), percentile_cont(0.5) within group (order by latency_ms) from check_results where checked_at >= (now() at time zone 'UTC')::date - 1 and checked_at < (now() at time zone 'UTC')::date group by 1, 2`,
    ],
  ];

  const explain = async (
    query: () => postgres.PendingQuery<postgres.Row[]>,
  ): Promise<{ Plan: PlanNode; 'Execution Time': number }> => {
    const [row] = await query();
    return (row as unknown as { 'QUERY PLAN': [{ Plan: PlanNode; 'Execution Time': number }] })[
      'QUERY PLAN'
    ][0];
  };
  const line = (name: string, plan: { Plan: PlanNode; 'Execution Time': number }): string =>
    `| ${name} | ${plan['Execution Time'].toFixed(2)} | ${walk(plan.Plan).slice(0, 4).join(' → ')} |`;

  const raw: string[] = [];
  const seqScans: typeof queries = [];
  console.log(
    '\n| query | execution, ms | plan (scans / indexes, actual rows) |\n| --- | --- | --- |',
  );
  for (const [name, query] of queries) {
    const plan = await explain(query);
    raw.push(`-- ${name}\n${JSON.stringify(plan, null, 2)}`);
    if (walk(plan.Plan).some((step) => step.startsWith('Seq Scan'))) seqScans.push([name, query]);
    console.log(line(name, plan));
  }

  // Where the planner chose a sequential scan, the same query with sequential scans disabled
  // shows what the index path would cost (one connection, max: 1, so the setting applies).
  if (seqScans.length > 0) {
    console.log('\n| query, enable_seqscan = off | execution, ms | plan |\n| --- | --- | --- |');
    await sql`set enable_seqscan = off`;
    for (const [name, query] of seqScans) console.log(line(name, await explain(query)));
    await sql`reset enable_seqscan`;
  }
  mkdirSync('reports/load', { recursive: true });
  writeFileSync('reports/load/explain.json.txt', raw.join('\n\n'));
  console.log('\nraw plans: reports/load/explain.json.txt');
  await sql.end();
  if (process.env['EXPLAIN_KEEP'] !== '1')
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  else console.log(`kept database ${dbName}`);
  await admin.end();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
