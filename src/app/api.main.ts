import { buildServer } from '../api/index.js';
import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { createContainer } from './container.js';
import { seedDemoData } from './demo-data.js';
import { startBackgroundJobs } from './jobs.js';
import { exitOnFatal, runProcess } from './lifecycle.js';

/** Composition root of the API process. */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);
  await runProcess('api', logger, async () => {
    const container = await createContainer(env, logger, 'api');
    if (container.storage === 'memory') {
      // Prototype: static demo data, and one process runs the background pipeline too.
      if (env.SEED_DEMO_DATA) await seedDemoData(container, env, logger);
      await startBackgroundJobs(container, env);
    }
    const app = buildServer({
      logger,
      services: container.services,
      idempotency: container.idempotency,
    });
    await app.listen({ host: env.HTTP_HOST, port: env.HTTP_PORT });
    return async () => {
      await app.close();
      await container.close();
    };
  });
}

main().catch(exitOnFatal);
