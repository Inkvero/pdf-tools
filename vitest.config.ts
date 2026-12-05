import { defineConfig, type ViteUserConfig } from 'vitest/config';

/** The test files that measure time: run one at a time, after all the others, so that no other file competes. */
const TIMED = ['test/budget.test.ts', 'test/hostile.test.ts', 'test/fuzz.test.ts'];

const config: ViteUserConfig = defineConfig({
  test: {
    // The hostile-input and fuzz tests measure time; give them room on slow machines.
    testTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: { name: 'unit', environment: 'node', globals: true, include: ['test/**/*.test.ts'], exclude: TIMED, sequence: { groupOrder: 0 } },
      },
      {
        extends: true,
        test: { name: 'timed', environment: 'node', globals: true, include: TIMED, fileParallelism: false, sequence: { groupOrder: 1 } },
      },
    ],
  },
});

export default config;
