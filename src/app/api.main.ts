import { buildServer } from '../api/index.js';
import { newBpId, runInContext } from '../platform/context.js';
import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { createContainer } from './container.js';
import { seedDemoData } from './demo-data.js';
import { startBackgroundJobs } from './jobs.js';

/**
 * Composition root of the API process. The process lifecycle (startup, shutdown) is a
 * business process of its own, so even these log lines carry a bpId.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);

  await runInContext({ bpId: newBpId(), kind: 'process', job: 'api-startup' }, async () => {
    const container = createContainer(env, logger);
    if (env.SEED_DEMO_DATA) await seedDemoData(container, env, logger);
    // Prototype (memory) mode: one process runs the background pipeline too.
    await startBackgroundJobs(container, env);
    const app = buildServer({ logger, services: container.services });

    const shutdown = (signal: NodeJS.Signals): void => {
      runInContext({ bpId: newBpId(), kind: 'process', job: 'api-shutdown' }, () => {
        logger.info({ signal }, 'shutting down');
        app
          .close()
          .then(() => container.close())
          .then(
            () => process.exit(0),
            (error: unknown) => {
              logger.error({ err: error }, 'graceful shutdown failed');
              process.exit(1);
            },
          );
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);

    await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
  });
}

main().catch((error: unknown) => {
  // Logger may not exist yet (e.g. invalid env), so fall back to stderr.
  process.stderr.write(
    `fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
