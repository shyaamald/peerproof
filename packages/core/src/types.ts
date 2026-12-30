export const DEFAULT_LIMITS = {
  maxBlockers: 50,
  maxPeerConflicts: 50,
  maxUsedSymbols: 200,
  maxBreakingHits: 100,
  maxBumps: 50,
  maxNotes: 30,
  maxScannedFiles: 2000,
} as const;

export type Limits = {
  maxBlockers: number;
  maxPeerConflicts: number;
  maxUsedSymbols: number;
  maxBreakingHits: number;
  maxBumps: number;
  maxNotes: number;
  maxScannedFiles: number;
};

export interface PackumentVersion {
  name?: string;
  version?: string;
  main?: string;
  module?: string;
  types?: string;
  typings?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  engines?: Record<string, string>;
  dist?: {
    tarball?: string;
    shasum?: string;
    integrity?: string;
  };
}

export interface Packument {
  name: string;
  'dist-tags'?: Record<string, string>;
  versions: Record<string, PackumentVersion>;
}

export interface RegistryClient {
  getPackument(pkgName: string): Promise<Packument | null>;
  getTarball(pkgName: string, version: string, tarballUrl?: string): Promise<Uint8Array | null>;
}

export interface PeerproofOptions {
  registry?: RegistryClient;
  registryUrl?: string;
  cacheDir?: string;
  cacheTtlMs?: number;
  fixtureRegistryDir?: string;
  nodeVersion?: string;
  limits?: Partial<Limits>;
}

export type DependencySection =
  | 'dependencies'
  | 'devDependencies'
  | 'optionalDependencies'
  | 'peerDependencies';

export interface DirectDependency {
  range: string;
  section: DependencySection;
}

export interface InstalledPackage {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  engines?: Record<string, string>;
}

export interface ProjectState {
  cwd: string;
  name?: string;
  version?: string;
  engines: Record<string, string>;
  peerDependencies: Record<string, string>;
  overrides: Record<string, unknown>;
  directDependencies: Map<string, DirectDependency>;
  installedPackages: Map<string, InstalledPackage>;
  hasLockfile: boolean;
  lockfileVersion?: number;
  detectedOtherLockfile?: 'pnpm-lock.yaml' | 'yarn.lock';
}

// Tool 1: check_upgrade_compat
export interface CheckUpgradeCompatInput {
  package: string;
  targetVersion: string;
  cwd: string;
}

export type CompatStatus = 'compatible' | 'conflict' | 'unknown';

export type BlockerKind =
  | 'engine'
  | 'sibling_constraint'
  | 'missing_package'
  | 'unknown_version'
  | 'invalid_range';

export interface Blocker {
  kind: BlockerKind;
  package: string;
  required: string;
  actual: string;
  reason: string;
}

export interface PeerConflict {
  sourcePackage: string;
  peerPackage: string;
  requiredRange: string;
  resolvedVersion: string | null;
  optional: boolean;
  direction: 'target_requires_local' | 'local_requires_target';
  reason: string;
}

export interface CheckUpgradeCompatOutput {
  status: CompatStatus;
  package: string;
  currentVersion: string | null;
  targetVersion: string;
  resolvedTargetVersion: string | null;
  blockers: Blocker[];
  peerConflicts: PeerConflict[];
  warnings?: string[];
  truncated?: boolean;
}

// Tool 2: diff_used_api
export interface DiffUsedApiInput {
  package: string;
  fromVersion: string;
  toVersion: string;
  cwd: string;
}

export interface BreakingHit {
  symbol: string;
  file: string;
  line: number;
  change: 'removed' | 'signature';
  detail?: string;
  subpath?: string;
}

export interface DiffUsedApiOutput {
  package: string;
  fromVersion: string;
  toVersion: string;
  usedSymbols: string[];
  breakingHits: BreakingHit[];
  warnings?: string[];
  truncated?: boolean;
}

// Tool 3: minimal_bump_plan
export interface MinimalBumpPlanInput {
  package: string;
  targetVersion: string;
  cwd: string;
}

export interface PackageBump {
  package: string;
  from: string;
  to: string;
}

export interface MinimalBumpPlanOutput {
  feasible: boolean;
  bumps: PackageBump[];
  notes: string[];
  truncated?: boolean;
}

export function resolveLimits(partial?: Partial<Limits>): Limits {
  return {
    maxBlockers: partial?.maxBlockers ?? DEFAULT_LIMITS.maxBlockers,
    maxPeerConflicts: partial?.maxPeerConflicts ?? DEFAULT_LIMITS.maxPeerConflicts,
    maxUsedSymbols: partial?.maxUsedSymbols ?? DEFAULT_LIMITS.maxUsedSymbols,
    maxBreakingHits: partial?.maxBreakingHits ?? DEFAULT_LIMITS.maxBreakingHits,
    maxBumps: partial?.maxBumps ?? DEFAULT_LIMITS.maxBumps,
    maxNotes: partial?.maxNotes ?? DEFAULT_LIMITS.maxNotes,
    maxScannedFiles: partial?.maxScannedFiles ?? DEFAULT_LIMITS.maxScannedFiles,
  };
}
