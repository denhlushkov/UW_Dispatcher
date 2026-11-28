import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { Logger } from '../logger.js';
import type { Database } from './database.js';

const FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
/** Any constant works; it only has to be the same in every process that migrates. */
const LOCK_KEY = 727_001;

/**
 * Forward-only SQL migrations (adr/0006): every file once, in order, each in its own
 * transaction; an advisory lock keeps two starting processes from migrating at the same time.
 */
export async function migrate(db: Database, directory: string, logger: Logger): Promise<string[]> {
  const files = (await readdir(directory)).filter((name) => FILE.test(name)).sort();
  return db.transaction('migrate', async (tx) => {
    await tx.query('lock', (sql) => sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
    await tx.query(
      'bootstrap',
      (sql) => sql`create table if not exists schema_migrations (
        version    text primary key,
        name       text not null,
        applied_at timestamptz not null default now()
      )`,
    );
    const applied = new Set(
      (
        await tx.query(
          'applied',
          (sql) => sql<{ version: string }[]>`select version from schema_migrations`,
        )
      ).map((row) => row.version),
    );
    const done: string[] = [];
    for (const name of files) {
      const version = name.slice(0, 4);
      if (applied.has(version)) continue;
      const ddl = await readFile(join(directory, name), 'utf8');
      // The only `unsafe` in the code base: trusted DDL from the repository, multi-statement.
      await tx.query(name, (sql) => sql.unsafe(ddl).simple());
      await tx.query(
        'record',
        (sql) => sql`insert into schema_migrations (version, name) values (${version}, ${name})`,
      );
      logger.info({ migration: name }, 'migration applied');
      done.push(name);
    }
    return done;
  });
}
