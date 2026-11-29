import { Redis } from 'ioredis';
import postgres from 'postgres';
import type { TestProject } from 'vitest/node';

import { Database } from '../../src/platform/db/database.js';
import { buildIndexes, migrateSchema, runDataMigrations } from '../../src/platform/db/migrate.js';
import { createLogger } from '../../src/platform/logger.js';

/**
 * Isolated environment per test run (Lab 2 recommendation, adr/0006): a fresh database
 * `uw_test_<run>` created from the migrations, and a Redis key prefix of its own; both are
 * removed afterwards. Two runs, two branches or the integration and e2e projects never share
 * data, and the developer's `uw_dev` database is never touched.
 */
const ADMIN_URL = process.env['TEST_PG_ADMIN_URL'] ?? 'postgres://uw:uw@127.0.0.1:55432/postgres';
const REDIS_URL = process.env['TEST_REDIS_URL'] ?? 'redis://127.0.0.1:56379';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
    redisUrl: string;
    queuePrefix: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const runId = `${Date.now().toString(36)}_${String(process.pid)}_${project.name}`;
  const dbName = `uw_test_${runId}`.replace(/[^a-z0-9_]/g, '_');
  const admin = postgres(ADMIN_URL, { max: 1, connect_timeout: 5, onnotice: () => undefined });
  try {
    await admin`select 1`;
  } catch (error) {
    await admin.end();
    throw new Error(
      `PostgreSQL for tests is not reachable at ${ADMIN_URL}: start it with \`npm run infra:up\` ` +
        `(or run everything with \`npm run test:all\`)`,
      { cause: error },
    );
  }
  // dbName is built from [a-z0-9_] only: safe as an identifier.
  await admin.unsafe(`create database ${dbName}`);
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;

  const logger = createLogger({ LOG_LEVEL: 'warn', NODE_ENV: 'test' });
  const db = await Database.connect(url.toString(), 2, logger);
  // The same three steps as a deployment, in order (adr/0009).
  await migrateSchema(db, 'migrations', logger, {
    lockTimeoutMs: 5000,
    statementTimeoutMs: 60_000,
  });
  await buildIndexes(db, 'migrations', logger);
  await runDataMigrations(db, 'migrations', logger);
  await db.close();

  // QUEUE_PREFIX allows 32 characters: base-36 time + pid + project initial.
  const queuePrefix = `uwt-${Date.now().toString(36)}-${process.pid.toString(36)}-${project.name.slice(0, 1)}`;
  project.provide('databaseUrl', url.toString());
  project.provide('redisUrl', REDIS_URL);
  project.provide('queuePrefix', queuePrefix);

  return async () => {
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.end();
    const redis = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
    await redis.connect();
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `${queuePrefix}:*`, 'COUNT', 500);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== '0');
    await redis.quit();
  };
}
