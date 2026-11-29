/**
 * Mutation testing (Lab 3): `npm run test:mutation` / `make mutation`.
 * Mutates the critical domain rules — the state machine, retry/backoff, probe classification,
 * statistics and monitor validation — and runs their unit tests against every mutant.
 * Report: reports/mutation/index.html (+ mutation.json); survivors are classified in
 * defense/lab3/DEFENSE.md.
 */
export default {
  testRunner: 'vitest',
  vitest: { configFile: 'vitest.mutation.config.ts', related: false },
  plugins: ['@stryker-mutator/vitest-runner', '@stryker-mutator/typescript-checker'],
  checkers: ['typescript'],
  tsconfigFile: 'tsconfig.json',
  typescriptChecker: { prioritizePerformanceOverAccuracy: true },
  mutate: [
    'src/modules/incident-engine/domain/state-machine.ts',
    'packages/delivery-engine/src/policy.ts',
    'packages/delivery-engine/src/engine.ts',
    'src/modules/notifications/domain/message.ts',
    'src/modules/probes/domain/classify.ts',
    'src/modules/probes/domain/stats.ts',
    'src/modules/catalog/domain/monitor.ts',
    'src/modules/catalog/domain/alert-channel.ts',
  ],
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'html', 'json'],
  htmlReporter: { fileName: 'reports/mutation/index.html' },
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  clearTextReporter: { allowColor: false, logTests: false, maxTestsToLog: 0 },
  thresholds: { high: 95, low: 85, break: 85 },
  // Build and report outputs are not inputs: copying them into the sandbox races with writers.
  ignorePatterns: ['reports', 'dist', 'coverage'],
  tempDirName: '.stryker-tmp',
  cleanTempDir: 'always',
};
