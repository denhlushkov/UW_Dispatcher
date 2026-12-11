import { z } from 'zod';

/** Same prefix as catalog's API_KEY_PREFIX; platform does not import from modules. */
const API_KEY_PREFIX = 'uwk_';

const ms = (fallback: number): z.ZodDefault<z.ZodCoercedNumber> =>
  z.coerce.number().int().positive().default(fallback);

/**
 * Process configuration. Parsed once at startup: an invalid environment must crash
 * the process before it accepts traffic (fail fast), never at the first request.
 */
const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    HTTP_HOST: z.string().min(1).default('127.0.0.1'),
    HTTP_PORT: z.coerce.number().int().min(0).max(65_535).default(3000),
    /** memory: prototype on static in-memory data; postgres: PostgreSQL + BullMQ/Redis. */
    STORAGE: z.enum(['memory', 'postgres']).default('memory'),
    /** api: HTTP only; worker: jobs only; all: both in one process (single-node staging). */
    PROCESS_ROLE: z.enum(['api', 'worker', 'all']).default('api'),
    /** The container runs schema migrations before serving (lab 4); dev uses db:migrate. */
    MIGRATE_ON_START: z.stringbool().default(false),
    MIGRATION_LOCK_TIMEOUT_MS: z.coerce.number().int().positive().default(5000),
    MIGRATION_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    /** The deployed commit: the Docker build arg, or Render's runtime variable. */
    APP_GIT_SHA: z.string().min(1).optional(),
    RENDER_GIT_COMMIT: z.string().min(1).optional(),
    /** Public base URL of this deployment (the staging seed monitors itself through it). */
    PUBLIC_URL: z.url().optional(),
    /**
     * API key of the seeded demo user outside memory mode: a secret of the environment.
     * A bare secret (Render's generateValue makes one) gets the uwk_ prefix, so the key to
     * send is uwk_<the value>; a value that already has the prefix is taken as it is.
     */
    DEMO_API_KEY: z
      .string()
      .trim()
      .min(20)
      .transform((key) => (key.startsWith(API_KEY_PREFIX) ? key : `${API_KEY_PREFIX}${key}`))
      .refine((key) => key.length >= 24, { error: 'too short' })
      .optional(),
    DATABASE_URL: z.url().optional(),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    REDIS_URL: z.url().optional(),
    QUEUE_PREFIX: z
      .string()
      .regex(/^[a-z0-9:_-]{1,32}$/)
      .default('uw'),
    /** Demo data: the public key in memory mode; DEMO_API_KEY elsewhere (staging), else skipped. */
    SEED_DEMO_DATA: z.stringbool().default(true),

    PROBE_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(20),
    OUTBOX_POLL_MS: ms(2000),
    DELIVERY_POLL_MS: ms(2000),
    RECONCILE_EVERY_MS: ms(60_000),
    RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(14),
    RETRY_BASE_DELAY_MS: ms(2000),
    RETRY_MAX_DELAY_MS: ms(600_000),

    TELEGRAM_BOT_TOKEN: z.string().min(1).optional(),
    TELEGRAM_API_URL: z.url().default('https://api.telegram.org'),
    EMAIL_API_URL: z.url().optional(),
    EMAIL_API_TOKEN: z.string().min(1).optional(),
    EMAIL_FROM: z.email().default('alerts@uw-dispatcher.local'),
    /** SSRF guard switch; unset = private targets allowed outside production only (lab 4). */
    OUTBOUND_ALLOW_PRIVATE: z.stringbool().optional(),
    /** Load tests (lab 5): log CPU / event-loop / memory samples at this interval. */
    PERF_SAMPLE_MS: z.coerce.number().int().min(100).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.STORAGE !== 'postgres') return;
    for (const key of ['DATABASE_URL', 'REDIS_URL'] as const) {
      if (env[key] === undefined)
        ctx.addIssue({ code: 'custom', path: [key], message: 'required when STORAGE=postgres' });
    }
  });

export type Env = z.infer<typeof EnvSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment configuration: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
