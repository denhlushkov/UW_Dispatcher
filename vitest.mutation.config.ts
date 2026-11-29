import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Test set for mutation testing (stryker.config.mjs): the unit tests of the mutated domain
 * modules only — fast, deterministic, no infrastructure, so thousands of runs stay cheap.
 * The library resolves to its sources next to this file, i.e. inside Stryker's sandbox, so an
 * import by package name sees the mutant (node_modules would link back to the original tree).
 */
export default defineConfig({
  resolve: {
    alias: {
      '@uw/delivery-engine': fileURLToPath(
        new URL('./packages/delivery-engine/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    include: ['src/modules/*/domain/**/*.test.ts', 'packages/*/src/**/*.test.ts'],
    environment: 'node',
  },
});
