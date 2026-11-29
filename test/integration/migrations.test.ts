import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';

import { Database } from '../../src/platform/db/database.js';
import {
  appliedSchemaVersion,
  buildIndexes,
  latestSchemaVersion,
  migrateSchema,
  runDataMigrations,
} from '../../src/platform/db/migrate.js';
import { createLogger } from '../../src/platform/logger.js';

/**
 * adr/0009 on a real PostgreSQL, against fixture migrations in a database of their own:
 * schema steps fail fast instead of blocking, index builds run concurrently and repair invalid
 * indexes, backfills run in batches until done, and every step is idempotent.
 */
const FIXTURES = 'test/fixtures/migrations';
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const fast = { lockTimeoutMs: 500, statementTimeoutMs: 5000 };
let adminUrl: URL;
let url: string;
let dbName: string;
let db: Database;
let raw: postgres.Sql;

beforeAll(async () => {
  adminUrl = new URL(inject('databaseUrl'));
  dbName = `${adminUrl.pathname.slice(1)}_migrations`;
  adminUrl.pathname = '/postgres';
  const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => undefined });
  await admin.unsafe(`create database ${dbName}`);
  await admin.end();
  const target = new URL(adminUrl);
  target.pathname = `/${dbName}`;
  url = target.toString();
  db = await Database.connect(url, 4, logger);
  raw = postgres(url, { max: 2, onnotice: () => undefined });
});

afterAll(async () => {
  await raw.end();
  await db.close();
  const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => undefined });
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.end();
});

describe('zero-downtime migration steps', () => {
  it('a database migrated before lab 4 (schema_migrations) is picked up, not re-applied', async () => {
    await raw`create table schema_migrations (version text primary key, name text not null, applied_at timestamptz not null default now())`;
    await raw`create table items (id int primary key, label text not null)`;
    await raw`insert into items select g, 'item ' || g from generate_series(1, 25) g`;
    await raw`insert into schema_migrations (version, name) values ('0001', '0001_items.sql')`;
    // Only 0002 is new; re-running 0001 would fail on "relation items already exists".
    expect(await migrateSchema(db, FIXTURES, logger, fast)).toEqual(['0002_items_note.sql']);
    expect(await appliedSchemaVersion(db)).toBe(await latestSchemaVersion(FIXTURES));
    expect(await migrateSchema(db, FIXTURES, logger, fast)).toEqual([]);
  });

  it('a schema step on a locked table fails within lock_timeout instead of blocking', async () => {
    await raw`delete from migrations_applied where kind = 'schema' and version = '0002'`;
    await raw`alter table items drop column note`;
    const blocker = await raw.reserve();
    await blocker`begin`;
    await blocker`lock table items in access exclusive mode`; // a long transaction of the old version
    const startedAt = Date.now();
    await expect(migrateSchema(db, FIXTURES, logger, fast)).rejects.toMatchObject({
      code: '55P03',
    }); // lock_not_available
    expect(Date.now() - startedAt).toBeLessThan(3000);
    await blocker`rollback`;
    blocker.release();
    expect(await migrateSchema(db, FIXTURES, logger, fast)).toEqual(['0002_items_note.sql']);
  });

  it('builds indexes concurrently, outside a transaction, and rebuilds an invalid one', async () => {
    expect(await buildIndexes(db, FIXTURES, logger)).toEqual(['0001_items_label.sql']);
    const valid = async (): Promise<boolean | undefined> =>
      (
        await raw<{ valid: boolean }[]>`
        select i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid
        where c.relname = 'items_label_idx'`
      )[0]?.valid;
    expect(await valid()).toBe(true);
    expect(await buildIndexes(db, FIXTURES, logger)).toEqual([]);

    // Simulate an interrupted CONCURRENTLY build: the index exists but is INVALID.
    await raw`update pg_index set indisvalid = false where indexrelid = 'items_label_idx'::regclass`;
    await raw`delete from migrations_applied where kind = 'indexes'`;
    expect(await buildIndexes(db, FIXTURES, logger)).toEqual(['0001_items_label.sql']);
    expect(await valid()).toBe(true);
  });

  it('runs a backfill in batches until no row changes, and only once', async () => {
    expect(await runDataMigrations(db, FIXTURES, logger, { pauseMs: 0 })).toEqual([
      '0001_items_note_backfill.sql',
    ]);
    const [left] = await raw<
      { n: number }[]
    >`select count(*)::int as n from items where note is null`;
    expect(left?.n).toBe(0);
    expect(await runDataMigrations(db, FIXTURES, logger, { pauseMs: 0 })).toEqual([]);
  });

  it('a second runner skips a step that is already running elsewhere (advisory lock)', async () => {
    await raw`delete from migrations_applied where kind = 'data'`;
    const other = await raw.reserve();
    await other`select pg_advisory_lock(727003)`;
    expect(await runDataMigrations(db, FIXTURES, logger, { pauseMs: 0 })).toEqual([]);
    await other`select pg_advisory_unlock(727003)`;
    other.release();
    expect(await runDataMigrations(db, FIXTURES, logger, { pauseMs: 0 })).toEqual([
      '0001_items_note_backfill.sql',
    ]);
  });
});
