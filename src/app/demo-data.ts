import { hashApiKey } from '../modules/catalog/index.js';
import { newBpId, runInContext } from '../platform/context.js';
import type { Env } from '../platform/env.js';
import type { Logger } from '../platform/logger.js';
import type { Container } from './container.js';

/**
 * The prototype's key is public on purpose (it is in the README) and only exists in memory mode,
 * inside one local process. Any other environment brings its own secret DEMO_API_KEY.
 */
const PUBLIC_PROTOTYPE_KEY = 'uwk_demo-prototype-key-not-a-secret';

/**
 * Demo data — a seed, deliberately *not* a migration (adr/0009): it is idempotent, opt-in per
 * environment (SEED_DEMO_DATA) and runs after the schema step, never in production.
 */
export async function seedDemoData(container: Container, env: Env, logger: Logger): Promise<void> {
  const apiKey = container.storage === 'memory' ? PUBLIC_PROTOTYPE_KEY : env.DEMO_API_KEY;
  if (apiKey === undefined) {
    logger.warn('SEED_DEMO_DATA is on but DEMO_API_KEY is not set: seed skipped');
    return;
  }
  const users = container.catalog.users;
  if ((await users.findIdByApiKeyHash(hashApiKey(apiKey))) !== null) {
    logger.info('demo data already present');
    return;
  }
  const user = await users.create({
    email: 'demo@uw-dispatcher.local',
    apiKeyHash: hashApiKey(apiKey),
  });
  const base =
    env.PUBLIC_URL ??
    `http://${env.HTTP_HOST}:${String(env.HTTP_PORT === 0 ? 3000 : env.HTTP_PORT)}`;

  await runInContext(
    { bpId: newBpId(), kind: 'process', job: 'seed', actorId: user.id },
    async () => {
      const { monitors, channels } = container.services;
      const policy = { degradedLatencyMs: 1500, failureThreshold: 3, recoveryThreshold: 2 };
      const target = { method: 'GET' as const, expectedStatus: [200], timeoutMs: 3000 };
      // Public targets only: on a deployment the SSRF guard refuses anything else.
      await monitors.create({
        name: 'self health',
        intervalSeconds: 60,
        target: { ...target, url: `${base}/health` },
        policy,
        subscriptions: [],
      });
      // Always 404: an incident to look at on a fresh environment.
      await monitors.create({
        name: 'missing page',
        intervalSeconds: 60,
        target: { ...target, url: `${base}/v1/__does-not-exist` },
        policy,
        subscriptions:
          container.storage === 'memory'
            ? [
                {
                  // Nothing listens on 59999: deliveries retry with backoff and end up dead (SC-05).
                  channelId: (
                    await channels.create('unreachable webhook', {
                      kind: 'webhook',
                      url: 'http://127.0.0.1:59999/hooks/uw',
                      signingSecret: 'demo-signing-secret-0001',
                    })
                  ).id,
                  minSeverity: 'degraded' as const,
                },
              ]
            : [],
      });
      logger.info({ demoUserId: user.id }, 'demo data seeded');
    },
  );
}
