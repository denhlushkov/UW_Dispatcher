import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { exitOnFatal, runProcess } from './lifecycle.js';
import { startProcess } from './process.js';

/**
 * Entry point of the container image (Dockerfile CMD). PROCESS_ROLE picks api / worker / all;
 * the image sets MIGRATE_ON_START=true, so staging and production migrate the same way.
 */
async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env);
  await runProcess(env.PROCESS_ROLE, logger, () => startProcess(env, logger));
}

main().catch(exitOnFatal);
