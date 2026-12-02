import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['test/**/*.test.ts'],
    // The hostile-input and fuzz tests measure time; give them room on slow machines.
    testTimeout: 60_000,
  },
});

export default config;
