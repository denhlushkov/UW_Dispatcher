import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { exitOnFatal, runProcess } from './lifecycle.js';
import { startProcess } from './process.js';

/**
 * Local entry of the worker process (`npm run dev:worker`): probes, incident evaluation, outbox
 * fan-out, deliveries, maintenance and post-deploy migrations. Scales horizontally — BullMQ
 * hands each tick to one worker, the delivery queue is leased with SKIP LOCKED.
 */
async function main(): Promise<void> {
  const env = loadEnv({ ...process.env, PROCESS_ROLE: 'worker' });
  if (env.STORAGE !== 'postgres') {
    throw new Error(
      'the worker needs STORAGE=postgres; in memory mode the api process runs the jobs',
    );
  }
  const logger = createLogger(env);
  await runProcess('worker', logger, () => startProcess(env, logger));
}

main().catch(exitOnFatal);
