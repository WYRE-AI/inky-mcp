import { defineConfig } from 'tsup';

export default defineConfig({
  // `http` is a dedicated startup entry (http-main.ts), not src/http.ts —
  // so the listener always starts under `node dist/http.js` even with ESM splitting.
  entry: { index: 'src/index.ts', http: 'src/http-main.ts' },
  format: ['esm'],
  target: 'node22',
  outDir: 'dist',
  clean: true,
  dts: true,
  sourcemap: true,
  banner: { js: '#!/usr/bin/env node' },
});
