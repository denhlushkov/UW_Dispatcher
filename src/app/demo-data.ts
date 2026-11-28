import { hashApiKey } from '../modules/catalog/index.js';
import { newBpId, runInContext } from '../platform/context.js';
import type { Env } from '../platform/env.js';
import type { Logger } from '../platform/logger.js';
import type { Container } from './container.js';

/**
 * Static data of the prototype (memory mode only). The key is public on purpose — it is in
 * the README — and works only against the in-memory store of a local process.
 */
const DEMO_API_KEY = 'uwk_demo-prototype-key-not-a-secret';

export async function seedDemoData(container: Container, env: Env, logger: Logger): Promise<void> {
  const user = await container.catalog.users.create({
    email: 'demo@uw-dispatcher.local',
    apiKeyHash: hashApiKey(DEMO_API_KEY),
  });
  const selfUrl = `http://${env.HTTP_HOST}:${env.HTTP_PORT === 0 ? 3000 : env.HTTP_PORT}/health`;

  await runInContext(
    { bpId: newBpId(), kind: 'process', job: 'seed', actorId: user.id },
    async () => {
      const { monitors, channels } = container.services;
      // Nothing listens on 59999: deliveries retry with backoff and end up dead (SC-05).
      const sink = await channels.create('unreachable webhook', {
        kind: 'webhook',
        url: 'http://127.0.0.1:59999/hooks/uw',
        signingSecret: 'demo-signing-secret-0001',
      });
      const subscriptions = [{ channelId: sink.id, minSeverity: 'degraded' as const }];
      const policy = { degradedLatencyMs: 1000, failureThreshold: 3, recoveryThreshold: 2 };
      await monitors.create({
        name: 'self health',
        intervalSeconds: 30,
        target: { url: selfUrl, method: 'GET', expectedStatus: [200], timeoutMs: 2000 },
        policy,
        subscriptions,
      });
      await monitors.create({
        name: 'refused port',
        intervalSeconds: 30,
        target: {
          url: 'http://127.0.0.1:59999/',
          method: 'GET',
          expectedStatus: [200],
          timeoutMs: 2000,
        },
        policy,
        subscriptions,
      });
      logger.info({ demoUserId: user.id, monitors: 2, channels: 1 }, 'demo data seeded');
    },
  );
}
