import semver from 'semver';
import { formatMissingLockfileWarning, loadProjectState } from './manifest.js';
import { resolveRegistryClient, resolveTargetVersion } from './registry.js';
import {
  resolveLimits,
  type Blocker,
  type CheckUpgradeCompatInput,
  type CheckUpgradeCompatOutput,
  type PackumentVersion,
  type PeerConflict,
  type PeerproofOptions,
  type ProjectState,
  type RegistryClient,
} from './types.js';

export interface EvaluatedCompat {
  blockers: Blocker[];
  peerConflicts: PeerConflict[];
}

export function checkNodeEngineCompat(
  pkgName: string,
  pkgVersion: string,
  requiredNodeRange: string,
  projectNodeRange: string | undefined,
  activeNodeVersion: string,
): Blocker | null {
  const validReq = semver.validRange(requiredNodeRange);
  if (!validReq) {
    return {
      kind: 'invalid_range',
      package: pkgName,
      required: requiredNodeRange,
      actual: projectNodeRange ?? activeNodeVersion,
      reason: `${pkgName}@${pkgVersion} declares an invalid engines.node range '${requiredNodeRange}'`,
    };
  }

  if (projectNodeRange) {
    const validProj = semver.validRange(projectNodeRange);
    if (validProj) {
      const minProj = semver.minVersion(validProj);
      if (!semver.intersects(validProj, validReq) || (minProj && !semver.satisfies(minProj, validReq))) {
        return {
          kind: 'engine',
          package: pkgName,
          required: requiredNodeRange,
          actual: projectNodeRange,
          reason: `${pkgName}@${pkgVersion} requires engines.node '${requiredNodeRange}', which is incompatible with project engines.node '${projectNodeRange}'`,
        };
      }
    }
  }

  const cleanActive = semver.valid(activeNodeVersion) ?? semver.coerce(activeNodeVersion)?.version;
  if (cleanActive && !semver.satisfies(cleanActive, validReq)) {
    return {
      kind: 'engine',
      package: pkgName,
      required: requiredNodeRange,
      actual: cleanActive,
      reason: `${pkgName}@${pkgVersion} requires engines.node '${requiredNodeRange}', but current Node is '${cleanActive}'`,
    };
  }

  return null;
}

export interface EvalStateOptions {
  project: ProjectState;
  plannedVersions: Map<string, string>;
  manifests: Map<string, PackumentVersion>;
  changedPackages: Set<string>;
  primaryPackage: string;
  nodeVersion: string;
}

/**
 * Shared deterministic constraint evaluator used by both `checkUpgradeCompat`
 * and `minimalBumpPlan` so compatibility checks and planning never diverge.
 */
export function evaluateStateCompat(opts: EvalStateOptions): EvaluatedCompat {
  const { project, plannedVersions, manifests, changedPackages, primaryPackage, nodeVersion } = opts;
  const blockers: Blocker[] = [];
  const peerConflicts: PeerConflict[] = [];
  const seenBlockers = new Set<string>();
  const seenPeers = new Set<string>();

  function pushBlocker(b: Blocker): void {
    const key = `${b.kind}:${b.package}:${b.required}:${b.actual}:${b.reason}`;
    if (seenBlockers.has(key)) return;
    seenBlockers.add(key);
    blockers.push(b);
  }

  function pushPeer(p: PeerConflict): void {
    const key = `${p.direction}:${p.sourcePackage}:${p.peerPackage}:${p.requiredRange}:${p.resolvedVersion ?? 'MISSING'}`;
    if (seenPeers.has(key)) return;
    seenPeers.add(key);
    peerConflicts.push(p);
  }

  // Build effective peer/dependency/engine view for every known package
  const allPackages = new Set<string>([
    ...project.installedPackages.keys(),
    ...project.directDependencies.keys(),
    ...plannedVersions.keys(),
  ]);

  const sortedPackages = [...allPackages].sort((a, b) => a.localeCompare(b));

  // 1. Check engines & root manifest constraints for every changed package
  const sortedChanged = [...changedPackages].sort((a, b) => a.localeCompare(b));
  for (const pkg of sortedChanged) {
    const ver = plannedVersions.get(pkg);
    const manifest = manifests.get(`${pkg}@${ver}`);
    if (!ver) continue;

    if (manifest?.engines?.node) {
      const engineBlocker = checkNodeEngineCompat(
        pkg,
        ver,
        manifest.engines.node,
        project.engines.node,
        nodeVersion,
      );
      if (engineBlocker) pushBlocker(engineBlocker);
    }

    const rootPeerRange = project.peerDependencies[pkg];
    if (rootPeerRange && semver.validRange(rootPeerRange) && !semver.satisfies(ver, rootPeerRange)) {
      pushBlocker({
        kind: 'sibling_constraint',
        package: pkg,
        required: rootPeerRange,
        actual: ver,
        reason: `Root package.json peerDependencies requires ${pkg}@'${rootPeerRange}', but target is ${ver}`,
      });
    }

    const overrideVal = project.overrides[pkg];
    if (
      typeof overrideVal === 'string' &&
      semver.validRange(overrideVal) &&
      !semver.satisfies(ver, overrideVal)
    ) {
      pushBlocker({
        kind: 'sibling_constraint',
        package: pkg,
        required: overrideVal,
        actual: ver,
        reason: `Root package.json overrides pins ${pkg} to '${overrideVal}', which excludes ${ver}`,
      });
    }
  }

  // 2. Check peerDependencies declared by changed packages (`target_requires_local`)
  for (const pkg of sortedChanged) {
    const ver = plannedVersions.get(pkg);
    if (!ver) continue;
    const manifest = manifests.get(`${pkg}@${ver}`);
    const peerDeps = manifest?.peerDependencies ?? {};
    const peerMeta = manifest?.peerDependenciesMeta ?? {};

    for (const peerName of Object.keys(peerDeps).sort((a, b) => a.localeCompare(b))) {
      const peerRange = peerDeps[peerName];
      const optional = Boolean(peerMeta[peerName]?.optional);
      const localVersion = plannedVersions.get(peerName);
      const directDep = project.directDependencies.get(peerName);

      if (!localVersion && !directDep) {
        if (!optional) {
          pushPeer({
            sourcePackage: pkg,
            peerPackage: peerName,
            requiredRange: peerRange,
            resolvedVersion: null,
            optional,
            direction: 'target_requires_local',
            reason: `${pkg}@${ver} requires peer ${peerName}@'${peerRange}', but ${peerName} is not installed`,
          });
        }
        continue;
      }

      if (localVersion) {
        if (!semver.validRange(peerRange)) {
          pushBlocker({
            kind: 'invalid_range',
            package: peerName,
            required: peerRange,
            actual: localVersion,
            reason: `${pkg}@${ver} declares invalid peer range '${peerRange}' for ${peerName}`,
          });
          continue;
        }
        if (!semver.satisfies(localVersion, peerRange)) {
          pushPeer({
            sourcePackage: pkg,
            peerPackage: peerName,
            requiredRange: peerRange,
            resolvedVersion: localVersion,
            optional,
            direction: 'target_requires_local',
            reason: `${pkg}@${ver} requires peer ${peerName}@'${peerRange}', but local version is ${localVersion}`,
          });
        }
      } else if (directDep) {
        if (semver.validRange(peerRange) && semver.validRange(directDep.range)) {
          if (!semver.intersects(directDep.range, peerRange)) {
            pushPeer({
              sourcePackage: pkg,
              peerPackage: peerName,
              requiredRange: peerRange,
              resolvedVersion: null,
              optional,
              direction: 'target_requires_local',
              reason: `${pkg}@${ver} requires peer ${peerName}@'${peerRange}', which does not intersect declared range '${directDep.range}'`,
            });
          }
        }
      }
    }
  }

  // 3. Check local siblings' peerDependencies and direct dependencies against changed packages
  for (const sibling of sortedPackages) {
    if (changedPackages.has(sibling)) continue;
    const siblingVer = plannedVersions.get(sibling);
    if (!siblingVer) continue;

    const installed = project.installedPackages.get(sibling);
    const manifest = manifests.get(`${sibling}@${siblingVer}`);
    const peerDeps = manifest?.peerDependencies ?? installed?.peerDependencies ?? {};
    const peerMeta = manifest?.peerDependenciesMeta ?? installed?.peerDependenciesMeta ?? {};
    const deps = manifest?.dependencies ?? installed?.dependencies ?? {};

    for (const targetPkg of sortedChanged) {
      const targetVer = plannedVersions.get(targetPkg);
      if (!targetVer) continue;

      const peerReq = peerDeps[targetPkg];
      if (peerReq && semver.validRange(peerReq) && !semver.satisfies(targetVer, peerReq)) {
        const optional = Boolean(peerMeta[targetPkg]?.optional);
        pushPeer({
          sourcePackage: sibling,
          peerPackage: targetPkg,
          requiredRange: peerReq,
          resolvedVersion: targetVer,
          optional,
          direction: 'local_requires_target',
          reason: `${sibling}@${siblingVer} requires peer ${targetPkg}@'${peerReq}', but target is ${targetVer}`,
        });
        continue;
      }

      const depReq = deps[targetPkg];
      if (
        depReq &&
        (project.directDependencies.has(targetPkg) || targetPkg === primaryPackage) &&
        semver.validRange(depReq) &&
        !semver.satisfies(targetVer, depReq)
      ) {
        pushBlocker({
          kind: 'sibling_constraint',
          package: sibling,
          required: `${targetPkg}@${depReq}`,
          actual: targetVer,
          reason: `${sibling}@${siblingVer} depends on ${targetPkg}@'${depReq}', which conflicts with target ${targetVer}`,
        });
      }
    }
  }

  return { blockers, peerConflicts };
}

export async function loadManifestForVersion(
  registry: RegistryClient,
  pkgName: string,
  version: string,
): Promise<PackumentVersion | null> {
  const packument = await registry.getPackument(pkgName);
  return packument?.versions?.[version] ?? null;
}

/**
 * Tool 1: Checks whether `package@targetVersion` satisfies local `peerDependencies`,
 * `engines`, and sibling version constraints.
 */
export async function checkUpgradeCompat(
  input: CheckUpgradeCompatInput,
  options: PeerproofOptions = {},
): Promise<CheckUpgradeCompatOutput> {
  const limits = resolveLimits(options.limits);
  const nodeVersion = options.nodeVersion ?? process.version;
  const registry = resolveRegistryClient(options);
  const project = await loadProjectState(input.cwd);

  const currentVersion = project.installedPackages.get(input.package)?.version ?? null;
  const lockfileWarning = formatMissingLockfileWarning(project);
  const warnings = lockfileWarning ? [lockfileWarning] : [];
  const packument = await registry.getPackument(input.package);

  if (!packument) {
    return {
      status: 'unknown',
      package: input.package,
      currentVersion,
      targetVersion: input.targetVersion,
      resolvedTargetVersion: null,
      blockers: [
        {
          kind: 'missing_package',
          package: input.package,
          required: input.targetVersion,
          actual: currentVersion ?? 'none',
          reason: `Package '${input.package}' was not found in the registry`,
        },
      ],
      peerConflicts: [],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const resolvedTargetVersion = resolveTargetVersion(packument, input.targetVersion);
  if (!resolvedTargetVersion) {
    return {
      status: 'unknown',
      package: input.package,
      currentVersion,
      targetVersion: input.targetVersion,
      resolvedTargetVersion: null,
      blockers: [
        {
          kind: 'unknown_version',
          package: input.package,
          required: input.targetVersion,
          actual: currentVersion ?? 'none',
          reason: `Version or range '${input.targetVersion}' could not be resolved for '${input.package}'`,
        },
      ],
      peerConflicts: [],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  const targetManifest = packument.versions[resolvedTargetVersion] ?? {};
  const plannedVersions = new Map<string, string>();
  for (const [name, info] of project.installedPackages) {
    plannedVersions.set(name, info.version);
  }
  plannedVersions.set(input.package, resolvedTargetVersion);

  const manifests = new Map<string, PackumentVersion>();
  manifests.set(`${input.package}@${resolvedTargetVersion}`, targetManifest);

  // Lockfile v2/v3 already records peerDependencies whenever a package has them.
  // Only hydrate missing metadata from the registry for lockfile v1 or lockfile-less projects.
  if (!project.hasLockfile || (project.lockfileVersion ?? 1) < 2) {
    const siblingLookups: Promise<void>[] = [];
    for (const [name, info] of project.installedPackages) {
      if (name === input.package || !project.directDependencies.has(name)) continue;
      if (!info.peerDependencies) {
        siblingLookups.push(
          loadManifestForVersion(registry, name, info.version)
            .then((m) => {
              if (m) manifests.set(`${name}@${info.version}`, m);
            })
            .catch(() => {
              // Keep read-only check resilient if an unrelated sibling packument is unavailable
            }),
        );
      }
    }
    await Promise.all(siblingLookups);
  }

  const { blockers, peerConflicts } = evaluateStateCompat({
    project,
    plannedVersions,
    manifests,
    changedPackages: new Set([input.package]),
    primaryPackage: input.package,
    nodeVersion,
  });

  const status = blockers.length > 0 || peerConflicts.length > 0 ? 'conflict' : 'compatible';
  const truncated =
    blockers.length > limits.maxBlockers || peerConflicts.length > limits.maxPeerConflicts;

  return {
    status,
    package: input.package,
    currentVersion,
    targetVersion: input.targetVersion,
    resolvedTargetVersion,
    blockers: blockers.slice(0, limits.maxBlockers),
    peerConflicts: peerConflicts.slice(0, limits.maxPeerConflicts),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(truncated ? { truncated } : {}),
  };
}
