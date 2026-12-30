import semver from 'semver';
import { checkNodeEngineCompat, evaluateStateCompat, loadManifestForVersion } from './compat.js';
import { formatMissingLockfileWarning, loadProjectState } from './manifest.js';
import { resolveRegistryClient, resolveTargetVersion } from './registry.js';
import {
  resolveLimits,
  type MinimalBumpPlanInput,
  type MinimalBumpPlanOutput,
  type PackageBump,
  type Packument,
  type PackumentVersion,
  type PeerproofOptions,
} from './types.js';

interface SearchState {
  planned: Map<string, string>;
  bumped: Set<string>;
  companionCount: number;
  majorCost: number;
  minorCost: number;
  sortKey: string;
}

const MAX_STATES = 200;
const MAX_DEPTH = 8;
const MAX_CANDIDATES_PER_CONFLICT = 6;

function isPrerelease(version: string): boolean {
  const pre = semver.prerelease(version);
  return pre !== null && pre.length > 0;
}

function selectRepresentativeVersions(
  versions: string[],
  currentVersion: string | null,
  maxCount: number,
): string[] {
  const sorted = [...versions].sort(semver.compare);
  if (sorted.length <= maxCount) return sorted;

  const byMajor = new Map<number, string[]>();
  for (const v of sorted) {
    const maj = semver.major(v);
    const list = byMajor.get(maj) ?? [];
    list.push(v);
    byMajor.set(maj, list);
  }

  const picked = new Set<string>();
  const majors = [...byMajor.keys()].sort((a, b) => a - b);

  // Pick the smallest version in each major line first (minimal bump preference)
  for (const maj of majors) {
    const list = byMajor.get(maj)!;
    picked.add(list[0]);
    if (picked.size >= maxCount) break;
  }

  // Then include the latest version in each major line (often satisfies newer peer constraints)
  if (picked.size < maxCount) {
    for (const maj of majors) {
      const list = byMajor.get(maj)!;
      picked.add(list[list.length - 1]);
      if (picked.size >= maxCount) break;
    }
  }

  // Prefer upgrades >= currentVersion first
  return [...picked].sort((a, b) => {
    if (currentVersion) {
      const aUp = semver.gte(a, currentVersion) ? 0 : 1;
      const bUp = semver.gte(b, currentVersion) ? 0 : 1;
      if (aUp !== bUp) return aUp - bUp;
    }
    return semver.compare(a, b);
  });
}

function computeBumpCost(
  fromVersion: string | null,
  toVersion: string,
): { major: number; minor: number } {
  if (!fromVersion || !semver.valid(fromVersion) || !semver.valid(toVersion)) {
    return { major: 0, minor: 0 };
  }
  const majorDiff = Math.abs(semver.major(toVersion) - semver.major(fromVersion));
  const minorDiff = Math.abs(semver.minor(toVersion) - semver.minor(fromVersion));
  return {
    major: majorDiff > 0 ? 1 : 0,
    minor: majorDiff === 0 && minorDiff > 0 ? 1 : 0,
  };
}

function buildStateKey(bumped: Set<string>, planned: Map<string, string>): string {
  return [...bumped]
    .sort((a, b) => a.localeCompare(b))
    .map((pkg) => `${pkg}@${planned.get(pkg) ?? ''}`)
    .join(',');
}

function compareStates(a: SearchState, b: SearchState): number {
  if (a.companionCount !== b.companionCount) return a.companionCount - b.companionCount;
  if (a.majorCost !== b.majorCost) return a.majorCost - b.majorCost;
  if (a.minorCost !== b.minorCost) return a.minorCost - b.minorCost;
  return a.sortKey.localeCompare(b.sortKey);
}

/**
 * Tool 3: Computes the smallest coordinated set of companion bumps needed so that
 * `package@targetVersion` satisfies local peer and manifest constraints.
 */
export async function minimalBumpPlan(
  input: MinimalBumpPlanInput,
  options: PeerproofOptions = {},
): Promise<MinimalBumpPlanOutput> {
  const limits = resolveLimits(options.limits);
  const nodeVersion = options.nodeVersion ?? process.version;
  const registry = resolveRegistryClient(options);
  const project = await loadProjectState(input.cwd);
  const lockfileWarning = formatMissingLockfileWarning(project);
  const withLockfileWarning = (items: string[]): string[] =>
    lockfileWarning ? [lockfileWarning, ...items] : items;

  const packumentCache = new Map<string, Packument | null>();
  async function getPackument(pkgName: string): Promise<Packument | null> {
    if (packumentCache.has(pkgName)) return packumentCache.get(pkgName) ?? null;
    const p = await registry.getPackument(pkgName);
    packumentCache.set(pkgName, p);
    return p;
  }

  const targetPackument = await getPackument(input.package);
  if (!targetPackument) {
    return {
      feasible: false,
      bumps: [],
      notes: withLockfileWarning([`Package '${input.package}' was not found in the registry.`]).slice(
        0,
        limits.maxNotes,
      ),
    };
  }

  const resolvedTargetVersion = resolveTargetVersion(targetPackument, input.targetVersion);
  if (!resolvedTargetVersion) {
    return {
      feasible: false,
      bumps: [],
      notes: withLockfileWarning([
        `Version or range '${input.targetVersion}' could not be resolved for '${input.package}'.`,
      ]).slice(0, limits.maxNotes),
    };
  }

  const manifests = new Map<string, PackumentVersion>();
  manifests.set(
    `${input.package}@${resolvedTargetVersion}`,
    targetPackument.versions[resolvedTargetVersion] ?? {},
  );

  // Lockfile v2/v3 already records peerDependencies whenever a package has them.
  // Only hydrate missing metadata from the registry for lockfile v1 or lockfile-less projects.
  if (!project.hasLockfile || (project.lockfileVersion ?? 1) < 2) {
    await Promise.all(
      [...project.installedPackages.entries()].map(async ([name, info]) => {
        if (name === input.package || !project.directDependencies.has(name) || info.peerDependencies) {
          return;
        }
        try {
          const m = await loadManifestForVersion(registry, name, info.version);
          if (m) manifests.set(`${name}@${info.version}`, m);
        } catch {
          // Ignore unavailable sibling metadata during best-effort hydration
        }
      }),
    );
  }

  const basePlanned = new Map<string, string>();
  for (const [name, info] of project.installedPackages) {
    basePlanned.set(name, info.version);
  }
  basePlanned.set(input.package, resolvedTargetVersion);

  const allowPrerelease =
    isPrerelease(resolvedTargetVersion) ||
    isPrerelease(project.installedPackages.get(input.package)?.version ?? '');

  // Check immediate hard blockers on the locked target itself (engines / root pins)
  const initialEval = evaluateStateCompat({
    project,
    plannedVersions: basePlanned,
    manifests,
    changedPackages: new Set([input.package]),
    primaryPackage: input.package,
    nodeVersion,
  });

  const hardTargetBlockers = initialEval.blockers.filter(
    (b) =>
      b.kind === 'engine' ||
      b.kind === 'invalid_range' ||
      (b.kind === 'sibling_constraint' && b.package === input.package),
  );
  if (hardTargetBlockers.length > 0) {
    return {
      feasible: false,
      bumps: [],
      notes: withLockfileWarning(hardTargetBlockers.map((b) => b.reason)).slice(0, limits.maxNotes),
    };
  }

  const currentTargetVer = project.installedPackages.get(input.package)?.version ?? null;
  if (initialEval.blockers.length === 0 && initialEval.peerConflicts.length === 0) {
    const bumps: PackageBump[] = [];
    if (currentTargetVer !== resolvedTargetVersion) {
      bumps.push({
        package: input.package,
        from: currentTargetVer ?? 'none',
        to: resolvedTargetVersion,
      });
    }
    return {
      feasible: true,
      bumps,
      notes: withLockfileWarning([
        'No companion bumps required; target version is compatible with local constraints.',
      ]).slice(0, limits.maxNotes),
    };
  }

  const initialState: SearchState = {
    planned: basePlanned,
    bumped: new Set([input.package]),
    companionCount: 0,
    majorCost: 0,
    minorCost: 0,
    sortKey: buildStateKey(new Set([input.package]), basePlanned),
  };

  const queue: SearchState[] = [initialState];
  const visited = new Set<string>([initialState.sortKey]);
  const failureNotes = new Set<string>();

  let statesExplored = 0;

  while (queue.length > 0 && statesExplored < MAX_STATES) {
    queue.sort(compareStates);
    const state = queue.shift()!;
    statesExplored++;

    const evalResult = evaluateStateCompat({
      project,
      plannedVersions: state.planned,
      manifests,
      changedPackages: state.bumped,
      primaryPackage: input.package,
      nodeVersion,
    });

    if (evalResult.blockers.length === 0 && evalResult.peerConflicts.length === 0) {
      const bumps: PackageBump[] = [];
      const notes: string[] = [];

      // Primary package bump first (if version changed)
      if (currentTargetVer !== resolvedTargetVersion) {
        bumps.push({
          package: input.package,
          from: currentTargetVer ?? 'none',
          to: resolvedTargetVersion,
        });
      }

      const companionPkgs = [...state.bumped]
        .filter((pkg) => pkg !== input.package)
        .sort((a, b) => a.localeCompare(b));

      for (const pkg of companionPkgs) {
        const from = project.installedPackages.get(pkg)?.version ?? 'none';
        const to = state.planned.get(pkg)!;
        if (from !== to) {
          bumps.push({ package: pkg, from, to });
          if (from === 'none') {
            notes.push(`Install ${pkg}@${to} (missing required peer dependency).`);
          } else {
            notes.push(`Bump ${pkg} from ${from} to ${to} to satisfy peer/manifest constraints.`);
          }
        }
      }

      if (notes.length === 0) {
        notes.push('All constraints satisfied.');
      }

      const finalNotes = withLockfileWarning(notes);
      const truncated = bumps.length > limits.maxBumps || finalNotes.length > limits.maxNotes;
      return {
        feasible: true,
        bumps: bumps.slice(0, limits.maxBumps),
        notes: finalNotes.slice(0, limits.maxNotes),
        ...(truncated ? { truncated } : {}),
      };
    }

    if (state.companionCount >= MAX_DEPTH) {
      failureNotes.add(`Search depth limit (${MAX_DEPTH}) reached before resolving all conflicts.`);
      continue;
    }

    // Pick the first deterministic conflict to resolve
    let pkgToBump: string | null = null;
    let candidateVersions: string[] = [];
    let reasonIfImpossible = '';

    if (evalResult.peerConflicts.length > 0) {
      const conflict = evalResult.peerConflicts[0];
      if (conflict.direction === 'target_requires_local') {
        const peerName = conflict.peerPackage;
        if (peerName === input.package) {
          failureNotes.add(conflict.reason);
          continue;
        }
        pkgToBump = peerName;
        const peerPackument = await getPackument(peerName);
        if (!peerPackument) {
          failureNotes.add(`Cannot find packument for peer '${peerName}' (needed by ${conflict.sourcePackage}).`);
          continue;
        }
        const curPeer = project.installedPackages.get(peerName)?.version ?? null;
        const allVers = Object.keys(peerPackument.versions ?? {}).filter((v) => {
          if (!semver.valid(v)) return false;
          if (!allowPrerelease && isPrerelease(v)) return false;
          if (!semver.satisfies(v, conflict.requiredRange)) return false;
          if (curPeer && semver.lt(v, curPeer)) return false;
          const m = peerPackument.versions[v];
          if (m?.engines?.node) {
            if (checkNodeEngineCompat(peerName, v, m.engines.node, project.engines.node, nodeVersion)) {
              return false;
            }
          }
          return true;
        });

        candidateVersions = selectRepresentativeVersions(
          allVers,
          curPeer,
          MAX_CANDIDATES_PER_CONFLICT,
        );
        reasonIfImpossible = `No published version of ${peerName} satisfies '${conflict.requiredRange}' required by ${conflict.sourcePackage} (and local Node engines).`;

        for (const v of candidateVersions) {
          manifests.set(`${peerName}@${v}`, peerPackument.versions[v] ?? {});
        }
      } else {
        // local_requires_target: bump sibling `conflict.sourcePackage`
        const sibling = conflict.sourcePackage;
        if (sibling === input.package) {
          failureNotes.add(conflict.reason);
          continue;
        }
        pkgToBump = sibling;
        const sibPackument = await getPackument(sibling);
        if (!sibPackument) {
          failureNotes.add(`Cannot find packument for '${sibling}' to check compatible upgrades.`);
          continue;
        }
        const curSib = project.installedPackages.get(sibling)?.version ?? null;
        const targetPeerVer = state.planned.get(conflict.peerPackage)!;

        const allVers = Object.keys(sibPackument.versions ?? {}).filter((v) => {
          if (!semver.valid(v)) return false;
          if (!allowPrerelease && isPrerelease(v)) return false;
          if (curSib && semver.lt(v, curSib)) return false;
          const m = sibPackument.versions[v];
          const peerReq = m?.peerDependencies?.[conflict.peerPackage];
          if (peerReq && semver.validRange(peerReq) && !semver.satisfies(targetPeerVer, peerReq)) {
            return false;
          }
          if (m?.engines?.node) {
            if (checkNodeEngineCompat(sibling, v, m.engines.node, project.engines.node, nodeVersion)) {
              return false;
            }
          }
          return true;
        });

        candidateVersions = selectRepresentativeVersions(
          allVers,
          curSib,
          MAX_CANDIDATES_PER_CONFLICT,
        );
        reasonIfImpossible = `No published version of ${sibling} supports ${conflict.peerPackage}@${targetPeerVer} (current ${sibling}@${curSib ?? 'none'} requires '${conflict.requiredRange}').`;

        for (const v of candidateVersions) {
          manifests.set(`${sibling}@${v}`, sibPackument.versions[v] ?? {});
        }
      }
    } else if (evalResult.blockers.length > 0) {
      const blocker = evalResult.blockers[0];
      if (blocker.kind !== 'sibling_constraint' || blocker.package === input.package) {
        failureNotes.add(blocker.reason);
        continue;
      }

      const sibling = blocker.package;
      pkgToBump = sibling;
      const sibPackument = await getPackument(sibling);
      if (!sibPackument) {
        failureNotes.add(`Cannot find packument for '${sibling}': ${blocker.reason}`);
        continue;
      }
      const curSib = project.installedPackages.get(sibling)?.version ?? null;
      const [depName] = blocker.required.split('@');
      const targetDepVer = state.planned.get(depName) ?? blocker.actual;

      const allVers = Object.keys(sibPackument.versions ?? {}).filter((v) => {
        if (!semver.valid(v)) return false;
        if (!allowPrerelease && isPrerelease(v)) return false;
        if (curSib && semver.lt(v, curSib)) return false;
        const m = sibPackument.versions[v];
        const depReq = m?.dependencies?.[depName];
        if (depReq && semver.validRange(depReq) && !semver.satisfies(targetDepVer, depReq)) {
          return false;
        }
        if (m?.engines?.node) {
          if (checkNodeEngineCompat(sibling, v, m.engines.node, project.engines.node, nodeVersion)) {
            return false;
          }
        }
        return true;
      });

      candidateVersions = selectRepresentativeVersions(
        allVers,
        curSib,
        MAX_CANDIDATES_PER_CONFLICT,
      );
      reasonIfImpossible = `No published version of ${sibling} resolves constraint: ${blocker.reason}`;

      for (const v of candidateVersions) {
        manifests.set(`${sibling}@${v}`, sibPackument.versions[v] ?? {});
      }
    }

    if (!pkgToBump || candidateVersions.length === 0) {
      if (reasonIfImpossible) failureNotes.add(reasonIfImpossible);
      continue;
    }

    for (const candidate of candidateVersions) {
      const nextPlanned = new Map(state.planned);
      nextPlanned.set(pkgToBump, candidate);
      const nextBumped = new Set(state.bumped);
      nextBumped.add(pkgToBump);

      const key = buildStateKey(nextBumped, nextPlanned);
      if (visited.has(key)) continue;
      visited.add(key);

      const fromVer = project.installedPackages.get(pkgToBump)?.version ?? null;
      const cost = computeBumpCost(fromVer, candidate);
      const isAlreadyBumped = state.bumped.has(pkgToBump);

      queue.push({
        planned: nextPlanned,
        bumped: nextBumped,
        companionCount: isAlreadyBumped ? state.companionCount : state.companionCount + 1,
        majorCost: state.majorCost + cost.major,
        minorCost: state.minorCost + cost.minor,
        sortKey: key,
      });
    }
  }

  const notes = withLockfileWarning([...failureNotes]);
  if (failureNotes.size === 0) {
    notes.push(`Could not find a conflict-free companion bump plan for ${input.package}@${resolvedTargetVersion}.`);
  }

  const truncated = notes.length > limits.maxNotes;
  return {
    feasible: false,
    bumps: [],
    notes: notes.slice(0, limits.maxNotes),
    ...(truncated ? { truncated } : {}),
  };
}
