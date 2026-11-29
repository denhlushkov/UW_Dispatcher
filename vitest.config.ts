import { defineConfig } from 'vitest/config';

/**
 * Test levels (standards/checks.md):
 * - unit        co-located src/**\/*.test.ts: no IO, in-memory adapters;
 * - integration test/integration: real PostgreSQL / Redis / HTTP, a fresh database per run;
 * - e2e         test/e2e: the *built* api and worker processes against real infrastructure;
 * - smoke       test/smoke: boots the built artifact and probes /health.
 * `npm run test:all` brings the infrastructure up and runs all four.
 */
const infra = {
  globalSetup: ['test/support/global-setup.ts'],
  environment: 'node' as const,
  // One database per project and run; files run one after another inside it.
  fileParallelism: false,
};

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['src/**/*.test.ts'], environment: 'node' } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
          ...infra,
        },
      },
      {
        test: {
          name: 'e2e',
          include: ['test/e2e/**/*.test.ts'],
          testTimeout: 90_000,
          hookTimeout: 60_000,
          ...infra,
        },
      },
      {
        test: {
          name: 'smoke',
          include: ['test/smoke/**/*.test.ts'],
          environment: 'node',
          testTimeout: 20_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/app/*.main.ts'],
      reporter: ['text-summary', 'html', 'json-summary'],
      reportsDirectory: 'reports/coverage',
      // Branch coverage of the critical logic is enforced, not just reported (standards/checks.md).
      thresholds: {
        // The module covered completely (Lab 3): the OK -> DEGRADED -> DOWN state machine.
        'src/modules/incident-engine/domain/**': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        // Every domain rule: classification, backoff, validation, statistics.
        'src/modules/*/domain/**': { branches: 95, lines: 100 },
        // Business operations and access checks.
        'src/modules/*/*.service.ts': { branches: 80, lines: 90 },
        statements: 80,
        branches: 70,
      },
    },
  },
});
