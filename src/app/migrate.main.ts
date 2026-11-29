import { fileURLToPath } from 'node:url';

import { newBpId, runInContext } from '../platform/context.js';
import { Database } from '../platform/db/database.js';
import { migrate } from '../platform/db/migrate.js';
import { loadEnv } from '../platform/env.js';
import { createLogger } from '../platform/logger.js';
import { exitOnFatal } from './lifecycle.js';

/** Same path from src/app (tsx) and dist/app (node): the repository's migrations/ folder. */
const MIGRATIONS = fileURLToPath(new URL('../../migrations', import.meta.url));

/** `npm run db:migrate`: applies pending migrations/*.sql to DATABASE_URL and exits. */
async function main(): Promise<void> {
  const env = loadEnv();
  if (env.DATABASE_URL === undefined) throw new Error('DATABASE_URL is required');
  const url = env.DATABASE_URL;
  const logger = createLogger(env);
  await runInContext({ bpId: newBpId(), kind: 'process', job: 'migrate' }, async () => {
    const db = await Database.connect(url, 1, logger);
    try {
      const applied = await migrate(db, MIGRATIONS, logger);
      logger.info(
        { applied: applied.length },
        applied.length > 0 ? 'migrations applied' : 'schema is up to date',
      );
    } finally {
      await db.close();
    }
  });
}

main().catch(exitOnFatal);
