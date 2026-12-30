import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const outDir = join(rootDir, 'dist');

await mkdir(outDir, { recursive: true });

const sharedConfig = {
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  external: [
    '@modelcontextprotocol/sdk',
    '@modelcontextprotocol/sdk/*',
    'semver',
    'typescript',
    'zod',
  ],
};

await esbuild.build({
  ...sharedConfig,
  entryPoints: [join(rootDir, 'packages', 'cli', 'src', 'bin.ts')],
  outfile: join(outDir, 'bin.js'),
});

await esbuild.build({
  ...sharedConfig,
  entryPoints: [join(rootDir, 'packages', 'core', 'src', 'index.ts')],
  outfile: join(outDir, 'index.js'),
});

console.error('Bundled dist/bin.js and dist/index.js');
