import { newBpId, runInContext } from '../platform/context.js';
import type { Logger } from '../platform/logger.js';

/**
 * Runs a process `main` as a business process of its own (startup lines carry a bpId too) and
 * wires graceful shutdown: SIGINT/SIGTERM run `stop` once, in a fresh context.
 */
export async function runProcess(
  name: string,
  logger: Logger,
  start: () => Promise<() => Promise<void>>,
): Promise<void> {
  const stop = await runInContext(
    { bpId: newBpId(), kind: 'process', job: `${name}-startup` },
    start,
  );
  const shutdown = (signal: NodeJS.Signals): void => {
    runInContext({ bpId: newBpId(), kind: 'process', job: `${name}-shutdown` }, () => {
      logger.info({ signal }, 'shutting down');
      stop().then(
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
  // A parent with an IPC channel (the load harness) can ask for the same graceful shutdown;
  // on Windows a "signal" from kill() terminates abruptly, before V8 writes its CPU profile.
  if (process.send) {
    process.on('message', (message) => {
      if (message === 'shutdown') shutdown('SIGTERM');
    });
  }
}

/** Last resort for errors before (or without) a logger, e.g. invalid env or unreachable DB. */
export function exitOnFatal(error: unknown): never {
  process.stderr.write(
    `fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
}
