import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { createContainer } from './container.js';
import { startBackgroundJobs } from './jobs.js';
import { exitOnFatal, runProcess } from './lifecycle.js';

/**
 * Composition root of the worker process (adr/0001): probes, incident evaluation, outbox
 * fan-out, deliveries and maintenance. Scales horizontally — BullMQ hands each tick to one
 * worker, the delivery queue is leased with SKIP LOCKED.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  if (env.STORAGE !== 'postgres') {
    throw new Error(
      'the worker needs STORAGE=postgres; in memory mode the api process runs the jobs',
    );
  }
  const logger = createLogger(env);
  await runProcess('worker', logger, async () => {
    const container = await createContainer(env, logger, 'worker');
    await startBackgroundJobs(container, env);
    logger.info({ probeConcurrency: env.PROBE_CONCURRENCY }, 'worker started');
    return () => container.close();
  });
}

main().catch(exitOnFatal);
