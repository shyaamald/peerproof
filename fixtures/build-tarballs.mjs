import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTarGz } from '../packages/core/dist/tar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tarballsDir = join(__dirname, 'registry', 'tarballs');

await mkdir(tarballsDir, { recursive: true });

const v140 = createTarGz({
  'package.json': JSON.stringify(
    {
      name: 'acme-core',
      version: '1.4.0',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
        './http': {
          types: './dist/http.d.ts',
          import: './dist/http.js',
        },
      },
    },
    null,
    2,
  ),
  'dist/index.d.ts': `export interface ClientOptions {
  timeout?: number;
  retries?: number;
}

export interface Client {
  close(): void;
}

export declare function createClient(url: string, opts?: ClientOptions): Promise<Client>;
export declare function legacyConnect(host: string): void;
export declare function formatToken(token: string): string;
export declare function ping(target: string): boolean;
export declare function oldHelper(): number;
export declare function unusedRemovedFn(): void;
`,
  'dist/http.d.ts': `export declare function fetchRaw(url: string): Promise<string>;
export declare function fetchJson<T>(url: string): Promise<T>;
`,
});

const v200 = createTarGz({
  'package.json': JSON.stringify(
    {
      name: 'acme-core',
      version: '2.0.0',
      exports: {
        '.': {
          types: './dist/index.d.ts',
          import: './dist/index.js',
        },
        './http': {
          types: './dist/http.d.ts',
          import: './dist/http.js',
        },
      },
    },
    null,
    2,
  ),
  'dist/index.d.ts': `export interface ClientOptions {
  apiKey: string;
  timeout?: number;
  retries?: number;
  debug?: boolean;
}

export interface Client {
  close(): void;
}

export declare function createClient(url: string, apiKey: string, opts?: ClientOptions): Promise<Client>;
export declare function formatToken(token: string, prefix?: string): string;
export declare function ping(host: string): boolean;
`,
  'dist/http.d.ts': `export declare function fetchJson<T>(url: string, init?: RequestInit): Promise<T>;
`,
});

await writeFile(join(tarballsDir, 'acme-core-1.4.0.tgz'), v140);
await writeFile(join(tarballsDir, 'acme-core-2.0.0.tgz'), v200);
console.error('Built offline fixture tarballs in', tarballsDir);
