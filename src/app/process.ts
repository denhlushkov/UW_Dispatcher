import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { buildServer, type Readiness, type VersionInfo } from '../api/index.js';
import { Database } from '../platform/db/database.js';
import {
  appliedSchemaVersion,
  buildIndexes,
  latestSchemaVersion,
  migrateSchema,
  runDataMigrations,
} from '../platform/db/migrate.js';
import type { Env } from '../platform/env.js';
import type { Logger } from '../platform/logger.js';
import { startPerfSampler } from '../platform/perf.js';
import { createContainer, type Container } from './container.js';
import { seedDemoData } from './demo-data.js';
import { startBackgroundJobs } from './jobs.js';

/** Same path from src/app (tsx) and dist/app (node, image): the repository's migrations/. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

function packageVersion(): string {
  const raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  return (JSON.parse(raw) as { version: string }).version;
}

async function readiness(container: Container, expectedSchema: string | null): Promise<Readiness> {
  const checks: Record<string, string> = {};
  let ready = true;
  if (container.db) {
    try {
      const applied = await appliedSchemaVersion(container.db);
      checks['database'] = 'ok';
      // A *newer* schema is fine: during blue-green the old version keeps serving on the
      // expanded schema of the new one (migrations are backward compatible, adr/0009).
      // Versions are zero-padded, so string order is numeric order.
      const fits = applied !== null && (expectedSchema === null || applied >= expectedSchema);
      checks['schema'] = fits
        ? `ok (${applied})`
        : `behind (${String(applied)} < ${String(expectedSchema)})`;
      ready &&= fits;
    } catch (error) {
      checks['database'] = error instanceof Error ? error.message : 'unavailable';
      ready = false;
    }
  }
  try {
    await container.scheduler.ping();
    checks['queue'] = 'ok';
  } catch {
    // Not a readiness condition: the API works without Redis (spec §7), reconciliation repairs.
    checks['queue'] = 'degraded';
  }
  return { ready, checks };
}

/**
 * One start sequence for every role and environment (adr/0009):
 * 1. schema migrations (container only, MIGRATE_ON_START) — failure aborts the start, so the
 *    new version never gets traffic and the old one keeps serving;
 * 2. seed (opt-in, idempotent, separate from migrations);
 * 3. background jobs, including the post-deploy index/data migrations (worker roles);
 * 4. HTTP (api roles) — /ready turns 200 only when the database and the schema fit this build.
 */
export async function startProcess(env: Env, logger: Logger): Promise<() => Promise<void>> {
  const role = env.PROCESS_ROLE;
  const stopSampler =
    env.PERF_SAMPLE_MS === undefined ? null : startPerfSampler(logger, env.PERF_SAMPLE_MS);
  if (env.STORAGE === 'postgres' && env.MIGRATE_ON_START) {
    if (env.DATABASE_URL === undefined) throw new Error('DATABASE_URL is required');
    const db = await Database.connect(env.DATABASE_URL, 1, logger);
    try {
      const applied = await migrateSchema(db, MIGRATIONS_DIR, logger, {
        lockTimeoutMs: env.MIGRATION_LOCK_TIMEOUT_MS,
        statementTimeoutMs: env.MIGRATION_STATEMENT_TIMEOUT_MS,
      });
      logger.info({ applied }, applied.length > 0 ? 'schema migrated' : 'schema is up to date');
    } finally {
      await db.close();
    }
  }

  const container = await createContainer(env, logger, role === 'api' ? 'api' : 'worker');
  if (env.SEED_DEMO_DATA) await seedDemoData(container, env, logger);

  // The prototype (memory) runs its pipeline in-process whatever the role.
  if (role !== 'api' || container.storage === 'memory') {
    const db = container.db;
    const postDeploy = db
      ? async (): Promise<void> => {
          await buildIndexes(db, MIGRATIONS_DIR, logger);
          await runDataMigrations(db, MIGRATIONS_DIR, logger);
        }
      : null;
    await startBackgroundJobs(container, env, postDeploy);
    logger.info({ role, probeConcurrency: env.PROBE_CONCURRENCY }, 'background jobs started');
  }

  if (role === 'worker') {
    return async () => {
      stopSampler?.();
      await container.close();
    };
  }

  const expectedSchema = container.db ? await latestSchemaVersion(MIGRATIONS_DIR) : null;
  const version: VersionInfo = {
    // The image build argument (CI) or Render's runtime variable; the image defaults to unknown.
    sha:
      [env.APP_GIT_SHA, env.RENDER_GIT_COMMIT].find((s) => s !== undefined && s !== 'unknown') ??
      'unknown',
    version: packageVersion(),
    startedAt: new Date().toISOString(),
    role,
    storage: env.STORAGE,
  };
  const app = buildServer({
    logger,
    services: container.services,
    idempotency: container.idempotency,
    health: { version, readiness: () => readiness(container, expectedSchema) },
  });
  await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
  return async () => {
    stopSampler?.();
    await app.close();
    await container.close();
  };
}
