import { defineConfig, type UserConfig } from 'tsdown';

// One ES module entry for Node. Declarations are emitted with Oxc and bundled into one index.d.ts.
// pdf-lib stays an external dependency: npm installs it next to this package.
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
