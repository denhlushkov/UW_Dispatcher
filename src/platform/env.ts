import { z } from 'zod';

const ms = (fallback: number): z.ZodDefault<z.ZodCoercedNumber> =>
  z.coerce.number().int().positive().default(fallback);

/**
 * Process configuration. Parsed once at startup: an invalid environment must crash
 * the process before it accepts traffic (fail fast), never at the first request.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  HTTP_HOST: z.string().min(1).default('127.0.0.1'),
  HTTP_PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
  /** Static demo data in the memory mode (prototype); never in production. */
  SEED_DEMO_DATA: z.stringbool().default(true),

  PROBE_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(20),
  OUTBOX_POLL_MS: ms(2000),
  DELIVERY_POLL_MS: ms(2000),
  RECONCILE_EVERY_MS: ms(60_000),
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
  RETRY_BASE_DELAY_MS: ms(2000),
  RETRY_MAX_DELAY_MS: ms(600_000),

  TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
  TELEGRAM_API_URL: z.url().default('https://api.telegram.org'),
  EMAIL_API_URL: z.url().optional(),
  EMAIL_API_TOKEN: z.string().min(1).optional(),
  EMAIL_FROM: z.email().default('alerts@uw-dispatcher.local'),
});

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
