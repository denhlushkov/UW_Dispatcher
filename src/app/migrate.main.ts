import { newBpId, runInContext } from '../platform/context.js';
import { Database } from '../platform/db/database.js';
import { buildIndexes, migrateSchema, runDataMigrations } from '../platform/db/migrate.js';
import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { exitOnFatal } from './lifecycle.js';
import { MIGRATIONS_DIR } from './process.js';

/**
 * `npm run db:migrate` (development): every step in order — schema, then indexes, then data.
 * Deployments split them: schema at container start, the rest in the worker's background.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  if (env.DATABASE_URL === undefined) throw new Error('DATABASE_URL is required');
  const url = env.DATABASE_URL;
  const logger = createLogger(env);
  await runInContext({ bpId: newBpId(), kind: 'process', job: 'migrate' }, async () => {
    const db = await Database.connect(url, 2, logger);
    try {
      const schema = await migrateSchema(db, MIGRATIONS_DIR, logger, {
        lockTimeoutMs: env.MIGRATION_LOCK_TIMEOUT_MS,
        statementTimeoutMs: env.MIGRATION_STATEMENT_TIMEOUT_MS,
      });
      const indexes = await buildIndexes(db, MIGRATIONS_DIR, logger);
      const data = await runDataMigrations(db, MIGRATIONS_DIR, logger);
      logger.info({ schema, indexes, data }, 'migrations done');
    } finally {
      await db.close();
    }
  });
}

main().catch(exitOnFatal);
