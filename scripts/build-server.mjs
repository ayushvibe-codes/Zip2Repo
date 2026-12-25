// Bundles the Express server into one JavaScript file, so production starts without tsx or TypeScript compilation.
import { build } from 'esbuild';

await build({
  entryPoints: ['server.ts'],
  outfile: 'dist-server/server.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  logLevel: 'info',
});
