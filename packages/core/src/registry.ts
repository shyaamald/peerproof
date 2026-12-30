import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import semver from 'semver';
import type { Packument, PeerproofOptions, RegistryClient } from './types.js';

const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;

interface CacheMeta {
  etag?: string;
  fetchedAt: number;
  url: string;
}

function hashKey(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function encodePackageFileName(pkgName: string): string {
  return pkgName.replace(/\//g, '__');
}

function encodePackageUrlPath(pkgName: string): string {
  if (pkgName.startsWith('@')) {
    return `@${encodeURIComponent(pkgName.slice(1))}`;
  }
  return encodeURIComponent(pkgName);
}

async function readIfExists(filePath: string): Promise<Uint8Array | null> {
  try {
    return await readFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export interface NpmRegistryClientOptions {
  registryUrl?: string;
  cacheDir?: string;
  cacheTtlMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Live npm registry client with local ETag + TTL disk caching outside the target cwd.
 */
export class NpmRegistryClient implements RegistryClient {
  private readonly registryUrl: string;
  private readonly cacheDir: string;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly memPackuments = new Map<string, Packument | null>();

  constructor(options: NpmRegistryClientOptions = {}) {
    this.registryUrl = (
      options.registryUrl ??
      process.env.PEERPROOF_REGISTRY ??
      DEFAULT_REGISTRY_URL
    ).replace(/\/+$/, '');
    this.cacheDir =
      options.cacheDir ?? process.env.PEERPROOF_CACHE_DIR ?? join(tmpdir(), 'peerproof-cache');
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async ensureCacheDir(): Promise<void> {
    await mkdir(this.cacheDir, { recursive: true });
  }

  async getPackument(pkgName: string): Promise<Packument | null> {
    if (this.memPackuments.has(pkgName)) {
      return this.memPackuments.get(pkgName) ?? null;
    }

    const url = `${this.registryUrl}/${encodePackageUrlPath(pkgName)}`;
    const key = hashKey(`packument:${url}`);
    const metaPath = join(this.cacheDir, `${key}.meta.json`);
    const bodyPath = join(this.cacheDir, `${key}.body.json`);

    const metaRaw = await readIfExists(metaPath);
    const bodyRaw = await readIfExists(bodyPath);
    let cachedMeta: CacheMeta | null = null;
    let cachedBody: Packument | null = null;
    if (metaRaw && bodyRaw) {
      try {
        cachedMeta = JSON.parse(Buffer.from(metaRaw).toString('utf8')) as CacheMeta;
        cachedBody = JSON.parse(Buffer.from(bodyRaw).toString('utf8')) as Packument;
      } catch {
        cachedMeta = null;
        cachedBody = null;
      }
    }

    const now = Date.now();
    if (cachedMeta && cachedBody && now - cachedMeta.fetchedAt < this.cacheTtlMs) {
      this.memPackuments.set(pkgName, cachedBody);
      return cachedBody;
    }

    const headers: Record<string, string> = {
      Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.9',
    };
    if (cachedMeta?.etag && cachedBody) {
      headers['If-None-Match'] = cachedMeta.etag;
    }

    const res = await this.fetchFn(url, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (res.status === 304 && cachedBody) {
      await this.ensureCacheDir();
      const updatedMeta: CacheMeta = {
        etag: res.headers.get('etag') ?? cachedMeta?.etag,
        fetchedAt: Date.now(),
        url,
      };
      await writeFile(metaPath, JSON.stringify(updatedMeta), 'utf8');
      this.memPackuments.set(pkgName, cachedBody);
      return cachedBody;
    }

    if (res.status === 404) {
      this.memPackuments.set(pkgName, null);
      return null;
    }

    if (res.status === 429) {
      throw new Error(`Registry rate limit (429) for ${pkgName}: ${url}. Retry later or use local cache.`);
    }

    if (!res.ok) {
      throw new Error(`Registry request failed (${res.status}) for ${pkgName}: ${url}`);
    }

    const text = await res.text();
    const parsed = JSON.parse(text) as Packument;
    const etag = res.headers.get('etag') ?? undefined;

    await this.ensureCacheDir();
    await writeFile(bodyPath, text, 'utf8');
    const newMeta: CacheMeta = { etag, fetchedAt: Date.now(), url };
    await writeFile(metaPath, JSON.stringify(newMeta), 'utf8');

    this.memPackuments.set(pkgName, parsed);
    return parsed;
  }

  async getTarball(pkgName: string, version: string, tarballUrl?: string): Promise<Uint8Array | null> {
    let url = tarballUrl;
    if (!url) {
      const packument = await this.getPackument(pkgName);
      url = packument?.versions?.[version]?.dist?.tarball;
    }
    if (!url) return null;

    const key = hashKey(`tarball:${pkgName}@${version}:${url}`);
    const tgzPath = join(this.cacheDir, `${key}.tgz`);

    const cached = await readIfExists(tgzPath);
    if (cached) {
      return new Uint8Array(cached);
    }

    const res = await this.fetchFn(url, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 404) return null;
    if (res.status === 429) {
      throw new Error(`Tarball rate limit (429) for ${pkgName}@${version}: ${url}. Retry later.`);
    }
    if (!res.ok) {
      throw new Error(`Tarball download failed (${res.status}) for ${pkgName}@${version}: ${url}`);
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    await this.ensureCacheDir();
    await writeFile(tgzPath, bytes);
    return bytes;
  }
}

/**
 * Completely offline registry client backed by local JSON packuments and `.tgz` tarballs.
 */
export class FixtureRegistryClient implements RegistryClient {
  private readonly fixturesDir: string;

  constructor(fixturesDir: string) {
    this.fixturesDir = fixturesDir;
  }

  async getPackument(pkgName: string): Promise<Packument | null> {
    const encoded = encodePackageFileName(pkgName);
    const candidates = [
      join(this.fixturesDir, 'packuments', `${encoded}.json`),
      join(this.fixturesDir, 'packuments', ...pkgName.split('/')) + '.json',
    ];
    for (const filePath of candidates) {
      const raw = await readIfExists(filePath);
      if (raw) {
        return JSON.parse(Buffer.from(raw).toString('utf8')) as Packument;
      }
    }
    return null;
  }

  async getTarball(pkgName: string, version: string): Promise<Uint8Array | null> {
    const encoded = encodePackageFileName(pkgName);
    const candidates = [
      join(this.fixturesDir, 'tarballs', `${encoded}-${version}.tgz`),
      join(this.fixturesDir, 'tarballs', ...pkgName.split('/')) + `-${version}.tgz`,
    ];
    for (const filePath of candidates) {
      const raw = await readIfExists(filePath);
      if (raw) {
        return new Uint8Array(raw);
      }
    }
    return null;
  }
}

export function resolveRegistryClient(options?: PeerproofOptions): RegistryClient {
  if (options?.registry) return options.registry;
  const fixtureDir = options?.fixtureRegistryDir ?? process.env.PEERPROOF_FIXTURE_REGISTRY;
  if (fixtureDir) return new FixtureRegistryClient(fixtureDir);
  return new NpmRegistryClient({
    registryUrl: options?.registryUrl,
    cacheDir: options?.cacheDir,
    cacheTtlMs: options?.cacheTtlMs,
  });
}

/**
 * Resolves a requested target string (exact version, dist-tag, or semver range)
 * to a concrete published version present in the packument.
 */
export function resolveTargetVersion(packument: Packument, targetVersion: string): string | null {
  const trimmed = targetVersion.trim();
  if (!trimmed) return null;

  const versions = Object.keys(packument.versions ?? {});
  if (versions.length === 0) return null;

  if (Object.prototype.hasOwnProperty.call(packument.versions, trimmed)) {
    return trimmed;
  }

  const distTag = packument['dist-tags']?.[trimmed];
  if (distTag && Object.prototype.hasOwnProperty.call(packument.versions, distTag)) {
    return distTag;
  }

  const validRange = semver.validRange(trimmed);
  if (validRange) {
    const match = semver.maxSatisfying(versions, validRange);
    if (match) return match;
  }

  return null;
}
