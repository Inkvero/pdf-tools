import { defineConfig, type ViteUserConfig } from 'vitest/config';

/** The test files that measure time: run one at a time, after all the others, so that no other file competes. */
const TIMED = ['test/budget.test.ts', 'test/hostile.test.ts', 'test/fuzz.test.ts', 'test/obj-keywords.test.ts', 'test/section-keywords.test.ts', 'test/trailer-read.test.ts', 'test/long-tokens.test.ts', 'test/metadata-text.test.ts', 'test/objstm-filing-time.test.ts', 'test/objstm-header-walk.test.ts', 'test/xref-passes-time.test.ts', 'test/decoders-stop.test.ts', 'test/decoders-abort-time.test.ts', 'test/claim-stop.test.ts', 'test/claim-stop-inside.test.ts', 'test/header-scan-gives-way.test.ts', 'test/claim-colon-time.test.ts', 'test/merge-intent-time.test.ts', 'test/merge-steps-time.test.ts', 'test/merge-walk-stop.test.ts', 'test/merge-shared-lang-time.test.ts', 'test/crypt-filters.test.ts', 'test/stamp-steps-time.test.ts', 'test/image-steps-time.test.ts', 'test/stamp-tree-steps-time.test.ts'];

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
        // (gc exposed so that a memory measurement starts from a collected heap, not from what earlier files left.)
        test: { name: 'timed', environment: 'node', globals: true, include: TIMED, fileParallelism: false, execArgv: ['--expose-gc'], sequence: { groupOrder: 1 } },
      },
    ],
  },
});

export default config;
