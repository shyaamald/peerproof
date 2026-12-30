export { checkUpgradeCompat, evaluateStateCompat, checkNodeEngineCompat } from './compat.js';
export { diffUsedApi, compareSymbols } from './apiDiff.js';
export { minimalBumpPlan } from './planner.js';
export { loadProjectState } from './manifest.js';
export { scanPackageUsages, type SymbolUsage, type ScanResult } from './importScanner.js';
export {
  extractPublicApiSurface,
  type ExportedSymbol,
  type PublicApiSurface,
} from './dtsExtractor.js';
export {
  NpmRegistryClient,
  FixtureRegistryClient,
  resolveRegistryClient,
  resolveTargetVersion,
  encodePackageFileName,
  type NpmRegistryClientOptions,
} from './registry.js';
export { extractTarGzFiles, createTarGz } from './tar.js';
export {
  DEFAULT_LIMITS,
  resolveLimits,
  type Limits,
  type Packument,
  type PackumentVersion,
  type RegistryClient,
  type PeerproofOptions,
  type DependencySection,
  type DirectDependency,
  type InstalledPackage,
  type ProjectState,
  type CheckUpgradeCompatInput,
  type CheckUpgradeCompatOutput,
  type CompatStatus,
  type BlockerKind,
  type Blocker,
  type PeerConflict,
  type DiffUsedApiInput,
  type DiffUsedApiOutput,
  type BreakingHit,
  type MinimalBumpPlanInput,
  type MinimalBumpPlanOutput,
  type PackageBump,
} from './types.js';
