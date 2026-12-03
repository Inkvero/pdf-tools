import { defineConfig, type UserConfig } from 'tsdown';

// One ES module entry for Node. Declarations are emitted with Oxc and bundled into one index.d.ts.
// The package has no runtime dependencies: everything is in the one file.
const config: UserConfig = defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  dts: { generator: 'oxc' },
  sourcemap: false,
  clean: true,
});

export default config;
