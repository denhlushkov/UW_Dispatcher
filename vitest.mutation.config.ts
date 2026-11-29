import { defineConfig } from 'vitest/config';

/**
 * Test set for mutation testing (stryker.config.mjs): the unit tests of the mutated domain
 * modules only — fast, deterministic, no infrastructure, so thousands of runs stay cheap.
 */
export default defineConfig({
  test: {
    include: ['src/modules/*/domain/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
  },
});
