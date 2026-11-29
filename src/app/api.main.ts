import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { exitOnFatal, runProcess } from './lifecycle.js';
import { startProcess } from './process.js';

/** Local entry of the API process (`npm run dev:api`); the image uses start.main.ts. */
async function main(): Promise<void> {
  const env = loadEnv({ ...process.env, PROCESS_ROLE: 'api' });
  const logger = createLogger(env);
  await runProcess('api', logger, () => startProcess(env, logger));
}

main().catch(exitOnFatal);
