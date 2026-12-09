import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  sourcemap: true,
  clean: true,
  noExternal: ['@klamp/shared'],
  async onSuccess() {
    // esbuild strips the `node:` prefix from builtin imports. `sqlite` is not
    // a package, so restore the specifier in the emitted bundle.
    const fs = await import('node:fs/promises');
    const file = 'dist/index.js';
    const source = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, source.replaceAll('from "sqlite"', 'from "node:sqlite"'));
  },
  banner: {
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
});
