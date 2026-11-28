import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

import { currentContext } from './context.js';
import type { Env } from './env.js';

export type { Logger };

/**
 * Root structured logger. The mixin runs on every log call and copies `bpId` (plus the actor
 * and job name) from the business-process context, so every line — HTTP, service, repository,
 * DB operation, job — is correlated without call sites passing ids (NFR-05, adr/0007).
 */
export function createLogger(
  env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>,
  destination?: DestinationStream,
): Logger {
  const options: LoggerOptions = {
    level: env.LOG_LEVEL,
    base: { service: 'uw-dispatcher' },
    timestamp: pino.stdTimeFunctions.isoTime,
    mixin() {
      const context = currentContext();
      if (!context) return {};
      return {
        bpId: context.bpId,
        ...(context.actorId === undefined ? {} : { userId: context.actorId }),
        ...(context.job === undefined ? {} : { job: context.job }),
      };
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'headers.authorization',
        '*.apiKey',
        'apiKey',
        '*.signingSecret',
        '*.*.signingSecret',
        '*.secret',
        '*.token',
      ],
      censor: '[redacted]',
    },
  };
  // A custom destination is for tests that assert on log lines.
  return destination ? pino(options, destination) : pino(options);
}
