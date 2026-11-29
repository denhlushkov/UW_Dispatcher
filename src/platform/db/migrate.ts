import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from '../logger.js';
import type { Database, Queryable } from './database.js';

/**
 * Zero-downtime migrations (adr/0009). Three kinds, three steps, three rule sets:
 *
 * - `schema/`  — structural, may take locks. Run at container start, all pending files in one
 *   transaction with a short `lock_timeout`/`statement_timeout`: a busy table fails the start in
 *   seconds instead of blocking traffic, and the previous version keeps serving (blue-green).
 *   Must be backward compatible with the running version (expand → migrate → contract).
 * - `indexes/` — one `CREATE INDEX CONCURRENTLY IF NOT EXISTS name …` per file. Never at start:
 *   on a big table it takes up to an hour, and a start-up timeout would turn it into a
 *   crash–restart loop. The worker builds them in the background, outside a transaction,
 *   without a statement timeout, and rebuilds an INVALID index left by an interrupted build.
 * - `data/`    — backfills: one idempotent statement that changes at most a batch of rows and is
 *   repeated until it changes none. Also in the background, never holding long locks.
 *
 * Seed data is not a migration (src/app/seed.ts) and never runs in production.
 */
type MigrationKind = 'schema' | 'indexes' | 'data';

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Advisory lock keys: one runner per kind across all processes of the cluster. */
const LOCK_KEYS: Record<MigrationKind, number> = {
  schema: 727_001,
  indexes: 727_002,
  data: 727_003,
};
const INDEX_NAME =
  /create\s+(?:unique\s+)?index\s+concurrently\s+if\s+not\s+exists\s+("?[\w$]+"?)/i;

interface PendingFile {
  version: string;
  name: string;
  text: string;
}

export interface SchemaOptions {
  lockTimeoutMs: number;
  statementTimeoutMs: number;
}

async function bootstrap(db: Queryable): Promise<void> {
  await db.query(
    'bootstrap',
    (sql) => sql`create table if not exists migrations_applied (
      kind        text not null,
      version     text not null,
      name        text not null,
      applied_at  timestamptz not null default now(),
      duration_ms int not null default 0,
      primary key (kind, version)
    )`,
  );
  // Databases migrated before lab 4 tracked schema files in schema_migrations.
  await db.query(
    'bootstrap.legacy',
    (sql) => sql`
      do $$ begin
        if to_regclass('schema_migrations') is not null then
          insert into migrations_applied (kind, version, name, applied_at)
          select 'schema', version, name, applied_at from schema_migrations
          on conflict do nothing;
        end if;
      end $$`,
  );
}

async function pending(db: Queryable, root: string, kind: MigrationKind): Promise<PendingFile[]> {
  const directory = join(root, kind);
  const names = (await readdir(directory).catch(() => [] as string[]))
    .filter((n) => FILE.test(n))
    .sort();
  const applied = new Set(
    (
      await db.query(
        `${kind}.applied`,
        (sql) =>
          sql<{ version: string }[]>`select version from migrations_applied where kind = ${kind}`,
      )
    ).map((row) => row.version),
  );
  const files: PendingFile[] = [];
  for (const name of names) {
    const version = name.slice(0, 4);
    if (!applied.has(version))
      files.push({ version, name, text: await readFile(join(directory, name), 'utf8') });
  }
  return files;
}

async function record(
  db: Queryable,
  kind: MigrationKind,
  file: PendingFile,
  startedAt: number,
): Promise<void> {
  const durationMs = Math.round(performance.now() - startedAt);
  await db.query(
    `${kind}.record`,
    (sql) => sql`
      insert into migrations_applied (kind, version, name, duration_ms)
      values (${kind}, ${file.version}, ${file.name}, ${durationMs})`,
  );
}

/** The newest schema version in the repository: what this build expects the database to have. */
export async function latestSchemaVersion(root: string): Promise<string | null> {
  const names = (await readdir(join(root, 'schema')).catch(() => [] as string[]))
    .filter((n) => FILE.test(n))
    .sort();
  return names.at(-1)?.slice(0, 4) ?? null;
}

export async function appliedSchemaVersion(db: Queryable): Promise<string | null> {
  const [row] = await db.query(
    'schema.version',
    (sql) => sql<{ version: string | null }[]>`
      select max(version) as version from migrations_applied where kind = 'schema'`,
  );
  return row?.version ?? null;
}

/** Container start, step 1. Throws on failure, so the new version never takes traffic. */
export async function migrateSchema(
  db: Database,
  root: string,
  logger: Logger,
  options: SchemaOptions,
): Promise<string[]> {
  return db.transaction('migrate.schema', async (tx) => {
    await tx.query('lock', (sql) => sql`select pg_advisory_xact_lock(${LOCK_KEYS.schema})`);
    await tx.query(
      'timeouts',
      (sql) =>
        sql`select set_config('lock_timeout', ${`${String(options.lockTimeoutMs)}ms`}, true), set_config('statement_timeout', ${`${String(options.statementTimeoutMs)}ms`}, true)`,
    );
    await bootstrap(tx);
    const files = await pending(tx, root, 'schema');
    for (const file of files) {
      const startedAt = performance.now();
      // `unsafe` is confined to trusted DDL files from the repository (adr/0006).
      await tx.query(file.name, (sql) => sql.unsafe(file.text).simple());
      await record(tx, 'schema', file, startedAt);
      logger.info({ migration: `schema/${file.name}` }, 'schema migration applied');
    }
    return files.map((f) => f.name);
  });
}

/** Runs `work` under a session advisory lock; another runner already holding it means skip. */
async function exclusively(
  db: Database,
  kind: MigrationKind,
  work: (session: Queryable) => Promise<string[]>,
): Promise<string[]> {
  return db.session(`migrate.${kind}`, async (session) => {
    const [lock] = await session.query(
      'try-lock',
      (sql) =>
        sql<{ locked: boolean }[]>`select pg_try_advisory_lock(${LOCK_KEYS[kind]}) as locked`,
    );
    if (lock?.locked !== true) return [];
    try {
      await bootstrap(session);
      return await work(session);
    } finally {
      await session.query('unlock', (sql) => sql`select pg_advisory_unlock(${LOCK_KEYS[kind]})`);
    }
  });
}

/** Background, after start: concurrent index builds, however long they take. */
export function buildIndexes(db: Database, root: string, logger: Logger): Promise<string[]> {
  return exclusively(db, 'indexes', async (session) => {
    await session.query(
      'no-timeout',
      (sql) => sql`select set_config('statement_timeout', '0', false)`,
    );
    const done: string[] = [];
    for (const file of await pending(session, root, 'indexes')) {
      const indexName = INDEX_NAME.exec(file.text)?.[1];
      if (indexName === undefined) {
        throw new Error(
          `indexes/${file.name}: expected one CREATE INDEX CONCURRENTLY IF NOT EXISTS <name>`,
        );
      }
      const bare = indexName.replaceAll('"', '');
      const [state] = await session.query(
        `${file.name}.state`,
        (sql) => sql<{ valid: boolean }[]>`
          select i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
          where c.relname = ${bare}`,
      );
      if (state?.valid === false) {
        // An interrupted concurrent build leaves an INVALID index that IF NOT EXISTS would keep.
        logger.warn({ index: bare }, 'dropping an invalid index left by an interrupted build');
        await session.query(
          `${file.name}.drop-invalid`,
          (sql) => sql`drop index concurrently if exists ${sql(bare)}`,
        );
      }
      const startedAt = performance.now();
      await session.query(file.name, (sql) => sql.unsafe(file.text).simple());
      await record(session, 'indexes', file, startedAt);
      logger.info(
        { migration: `indexes/${file.name}`, ms: Math.round(performance.now() - startedAt) },
        'index built',
      );
      done.push(file.name);
    }
    return done;
  });
}

/** Background, after start: backfills in batches until a batch changes no rows. */
export function runDataMigrations(
  db: Database,
  root: string,
  logger: Logger,
  options: { pauseMs: number } = { pauseMs: 50 },
): Promise<string[]> {
  return exclusively(db, 'data', async (session) => {
    const done: string[] = [];
    for (const file of await pending(session, root, 'data')) {
      const startedAt = performance.now();
      let batches = 0;
      let rows = 0;
      for (;;) {
        const result = await session.query(`${file.name}.batch`, (sql) => sql.unsafe(file.text));
        if (result.count === 0) break;
        batches += 1;
        rows += result.count;
        await new Promise((resolve) => setTimeout(resolve, options.pauseMs));
      }
      await record(session, 'data', file, startedAt);
      logger.info({ migration: `data/${file.name}`, batches, rows }, 'data migration done');
      done.push(file.name);
    }
    return done;
  });
}
