import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DependencySection, DirectDependency, InstalledPackage, ProjectState } from './types.js';

interface RawPackageJson {
  name?: string;
  version?: string;
  engines?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  overrides?: Record<string, unknown>;
}

interface RawLockPackageEntry {
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  engines?: Record<string, string>;
}

interface RawLockV1Entry {
  version?: string;
  requires?: Record<string, string>;
}

interface RawPackageLock {
  lockfileVersion?: number;
  packages?: Record<string, RawLockPackageEntry>;
  dependencies?: Record<string, RawLockV1Entry>;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const content = await readFile(filePath, 'utf8');
    return JSON.parse(content) as T;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    throw err;
  }
}

function extractTopLevelPackageName(lockKey: string): string | null {
  if (!lockKey.startsWith('node_modules/')) return null;
  const rest = lockKey.slice('node_modules/'.length);
  if (!rest || rest.includes('/node_modules/')) return null;
  if (rest.startsWith('@')) {
    const parts = rest.split('/');
    if (parts.length !== 2) return null;
    return rest;
  }
  if (rest.includes('/')) return null;
  return rest;
}

function addSection(
  target: Map<string, DirectDependency>,
  deps: Record<string, string> | undefined,
  section: DependencySection,
): void {
  if (!deps) return;
  for (const [name, range] of Object.entries(deps)) {
    if (typeof range === 'string' && !target.has(name)) {
      target.set(name, { range, section });
    }
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export function formatMissingLockfileWarning(project: ProjectState): string | null {
  if (project.hasLockfile) return null;
  if (project.detectedOtherLockfile) {
    return `No package-lock.json found (detected ${project.detectedOtherLockfile}, which v1 does not parse). Results rely on package.json and installed node_modules.`;
  }
  return 'No package-lock.json found. Results rely on package.json and installed node_modules.';
}

/**
 * Strictly read-only loader for `package.json` and `package-lock.json`
 * (with fallback to `node_modules/<pkg>/package.json` when no lockfile exists).
 */
export async function loadProjectState(cwd: string): Promise<ProjectState> {
  const pkgJsonPath = join(cwd, 'package.json');
  const pkgJson = await readJsonFile<RawPackageJson>(pkgJsonPath);
  if (!pkgJson) {
    throw new Error(`No package.json found at ${pkgJsonPath}`);
  }

  const directDependencies = new Map<string, DirectDependency>();
  addSection(directDependencies, pkgJson.dependencies, 'dependencies');
  addSection(directDependencies, pkgJson.optionalDependencies, 'optionalDependencies');
  addSection(directDependencies, pkgJson.devDependencies, 'devDependencies');
  addSection(directDependencies, pkgJson.peerDependencies, 'peerDependencies');

  const installedPackages = new Map<string, InstalledPackage>();
  const lockfilePath = join(cwd, 'package-lock.json');
  const lockfile = await readJsonFile<RawPackageLock>(lockfilePath);

  if (lockfile) {
    if (lockfile.packages && typeof lockfile.packages === 'object') {
      for (const [key, entry] of Object.entries(lockfile.packages)) {
        const pkgName = extractTopLevelPackageName(key);
        if (!pkgName || !entry?.version) continue;
        installedPackages.set(pkgName, {
          name: pkgName,
          version: entry.version,
          dependencies: entry.dependencies,
          optionalDependencies: entry.optionalDependencies,
          peerDependencies: entry.peerDependencies,
          peerDependenciesMeta: entry.peerDependenciesMeta,
          engines: entry.engines,
        });
      }
    } else if (lockfile.dependencies && typeof lockfile.dependencies === 'object') {
      for (const [pkgName, entry] of Object.entries(lockfile.dependencies)) {
        if (!entry?.version) continue;
        installedPackages.set(pkgName, {
          name: pkgName,
          version: entry.version,
          dependencies: entry.requires,
        });
      }
    }
  } else {
    // Fallback: inspect installed node_modules/<pkg>/package.json read-only
    for (const pkgName of directDependencies.keys()) {
      const modPkgPath = join(cwd, 'node_modules', ...pkgName.split('/'), 'package.json');
      const modPkg = await readJsonFile<RawPackageJson>(modPkgPath);
      if (modPkg?.version) {
        installedPackages.set(pkgName, {
          name: pkgName,
          version: modPkg.version,
          dependencies: modPkg.dependencies,
          optionalDependencies: modPkg.optionalDependencies,
          peerDependencies: modPkg.peerDependencies,
          peerDependenciesMeta: modPkg.peerDependenciesMeta,
          engines: modPkg.engines,
        });
      }
    }
  }

  let detectedOtherLockfile: 'pnpm-lock.yaml' | 'yarn.lock' | undefined;
  if (!lockfile) {
    if (await fileExists(join(cwd, 'pnpm-lock.yaml'))) {
      detectedOtherLockfile = 'pnpm-lock.yaml';
    } else if (await fileExists(join(cwd, 'yarn.lock'))) {
      detectedOtherLockfile = 'yarn.lock';
    }
  }

  return {
    cwd,
    name: pkgJson.name,
    version: pkgJson.version,
    engines: pkgJson.engines ?? {},
    peerDependencies: pkgJson.peerDependencies ?? {},
    overrides: pkgJson.overrides ?? {},
    directDependencies,
    installedPackages,
    hasLockfile: Boolean(lockfile),
    lockfileVersion: lockfile?.lockfileVersion,
    ...(detectedOtherLockfile ? { detectedOtherLockfile } : {}),
  };
}
