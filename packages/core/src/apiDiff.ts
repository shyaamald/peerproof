import semver from 'semver';
import {
  extractPublicApiSurface,
  type ExportedSymbol,
  type FunctionSignatureDescriptor,
  type MemberDescriptor,
} from './dtsExtractor.js';
import { scanPackageUsages } from './importScanner.js';
import { resolveRegistryClient, resolveTargetVersion } from './registry.js';
import {
  resolveLimits,
  type BreakingHit,
  type DiffUsedApiInput,
  type DiffUsedApiOutput,
  type Packument,
  type PeerproofOptions,
} from './types.js';

function splitTopLevelUnion(typeStr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < typeStr.length; i++) {
    const ch = typeStr[i];
    if (ch === '(' || ch === '<' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === '>' || ch === ']' || ch === '}') depth--;
    else if (ch === '|' && depth === 0) {
      parts.push(typeStr.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(typeStr.slice(start).trim());
  return parts.filter(Boolean);
}

function isTypeCompatibleAsParameter(fromType: string, toType: string): boolean {
  if (fromType === toType) return true;
  if (toType === 'any' || toType === 'unknown') return true;
  const fromParts = splitTopLevelUnion(fromType);
  const toParts = new Set(splitTopLevelUnion(toType));
  return fromParts.every((p) => toParts.has(p));
}

function isTypeCompatibleAsReturn(fromType: string, toType: string): boolean {
  if (fromType === toType) return true;
  if (fromType === 'void' || fromType === 'unknown' || fromType === 'any') return true;
  return false;
}

function countRequiredParams(sig: FunctionSignatureDescriptor): number {
  let req = 0;
  for (const p of sig.params) {
    if (!p.optional && !p.rest) req++;
  }
  return req;
}

function hasRestParam(sig: FunctionSignatureDescriptor): boolean {
  return sig.params.some((p) => p.rest);
}

function diagnoseSignatureMismatch(
  fromSig: FunctionSignatureDescriptor,
  toSig: FunctionSignatureDescriptor,
): string | null {
  // Type parameter checks: target cannot require more type arguments than source provided
  if (toSig.typeParams.requiredCount > fromSig.typeParams.totalCount) {
    return 'requires new type parameter';
  }
  if (fromSig.typeParams.requiredCount > toSig.typeParams.totalCount) {
    return 'type parameter removed';
  }

  const fromReq = countRequiredParams(fromSig);
  const toReq = countRequiredParams(toSig);
  if (toReq > fromReq) {
    return 'requires new argument';
  }

  const fromHasRest = hasRestParam(fromSig);
  const toHasRest = hasRestParam(toSig);
  if (fromHasRest && !toHasRest) {
    return 'accepts fewer arguments';
  }
  if (!toHasRest && fromSig.params.length > toSig.params.length) {
    return 'accepts fewer arguments';
  }

  const compareCount = Math.min(fromSig.params.length, toSig.params.length);
  for (let i = 0; i < compareCount; i++) {
    const fp = fromSig.params[i];
    const tp = toSig.params[i];
    if (fp.optional && !tp.optional && !tp.rest) {
      return 'optional argument is now required';
    }
    if (!fp.rest && !tp.rest) {
      if (!isTypeCompatibleAsParameter(fp.type, tp.type)) {
        return 'argument type changed';
      }
    } else if (fp.rest && tp.rest) {
      if (!isTypeCompatibleAsParameter(fp.type, tp.type)) {
        return 'argument type changed';
      }
    }
  }

  if (!isTypeCompatibleAsReturn(fromSig.returnType, toSig.returnType)) {
    return 'return type changed';
  }

  return null;
}

function compareSignatureLists(
  fromSigs: FunctionSignatureDescriptor[],
  toSigs: FunctionSignatureDescriptor[],
): { breaking: boolean; detail?: string } {
  for (const fSig of fromSigs) {
    const reasons: string[] = [];
    let matched = false;
    for (const tSig of toSigs) {
      const reason = diagnoseSignatureMismatch(fSig, tSig);
      if (reason === null) {
        matched = true;
        break;
      }
      reasons.push(reason);
    }
    if (!matched) {
      return {
        breaking: true,
        detail: reasons[0] ?? 'signature changed',
      };
    }
  }
  return { breaking: false };
}

function compareMembers(
  fromMembers: Map<string, MemberDescriptor>,
  toMembers: Map<string, MemberDescriptor>,
): { breaking: boolean; detail?: string } {
  for (const [name, fMember] of fromMembers) {
    const tMember = toMembers.get(name);
    if (!tMember) {
      return {
        breaking: true,
        detail: fMember.isMethod ? `method '${name}' removed` : `field '${name}' removed`,
      };
    }
    if (fMember.optional && !tMember.optional) {
      return { breaking: true, detail: `field '${name}' is now required` };
    }
    if (!fMember.readonly && tMember.readonly) {
      return { breaking: true, detail: `field '${name}' is now readonly` };
    }
    if (fMember.isMethod !== tMember.isMethod) {
      return { breaking: true, detail: `field '${name}' changed kind` };
    }
    if (fMember.signatures && tMember.signatures) {
      const sigDiff = compareSignatureLists(fMember.signatures, tMember.signatures);
      if (sigDiff.breaking) {
        return { breaking: true, detail: `method '${name}' ${sigDiff.detail}` };
      }
    } else if (fMember.type !== tMember.type) {
      return {
        breaking: true,
        detail: `field '${name}' type changed`,
      };
    }
  }

  for (const [name, tMember] of toMembers) {
    if (!fromMembers.has(name) && !tMember.optional) {
      return { breaking: true, detail: `requires new field '${name}'` };
    }
  }

  return { breaking: false };
}

export function compareSymbols(
  fromSym: ExportedSymbol,
  toSym: ExportedSymbol,
): { breaking: boolean; detail?: string } {
  if (fromSym.kind !== toSym.kind) {
    return {
      breaking: true,
      detail: `Changed kind from ${fromSym.kind} to ${toSym.kind}`,
    };
  }

  switch (fromSym.kind) {
    case 'function': {
      return compareSignatureLists(fromSym.signatures ?? [], toSym.signatures ?? []);
    }
    case 'interface': {
      return compareMembers(fromSym.members ?? new Map(), toSym.members ?? new Map());
    }
    case 'class': {
      if (!fromSym.isAbstract && toSym.isAbstract) {
        return { breaking: true, detail: 'Class became abstract' };
      }
      if (fromSym.constructors && fromSym.constructors.length > 0) {
        const tCtors = toSym.constructors ?? [];
        if (tCtors.length === 0) {
          return { breaking: true, detail: 'Constructor signature changed' };
        }
        const ctorDiff = compareSignatureLists(fromSym.constructors, tCtors);
        if (ctorDiff.breaking) {
          return { breaking: true, detail: `Constructor: ${ctorDiff.detail}` };
        }
      } else if (toSym.constructors && toSym.constructors.length > 0) {
        const hasZeroArg = toSym.constructors.some((c) => countRequiredParams(c) === 0);
        if (!hasZeroArg) {
          return { breaking: true, detail: 'Constructor now requires arguments' };
        }
      }
      return compareMembers(fromSym.members ?? new Map(), toSym.members ?? new Map());
    }
    case 'enum': {
      const fMembers = fromSym.enumMembers ?? new Map();
      const tMembers = toSym.enumMembers ?? new Map();
      for (const [name, fVal] of fMembers) {
        if (!tMembers.has(name)) {
          return { breaking: true, detail: `Removed enum member '${name}'` };
        }
        const tVal = tMembers.get(name);
        if (fVal !== tVal) {
          return {
            breaking: true,
            detail: `Enum member '${name}' value changed from ${fVal ?? 'auto'} to ${tVal ?? 'auto'}`,
          };
        }
      }
      return { breaking: false };
    }
    case 'type': {
      if (fromSym.objectMembers && toSym.objectMembers) {
        return compareMembers(fromSym.objectMembers, toSym.objectMembers);
      }
      if (fromSym.unionMembers && toSym.unionMembers) {
        const toSet = new Set(toSym.unionMembers);
        const removed = fromSym.unionMembers.filter((m) => !toSet.has(m));
        if (removed.length > 0) {
          return {
            breaking: true,
            detail: `Removed union member(s): ${removed.join(', ')}`,
          };
        }
        return { breaking: false };
      }
      if (fromSym.normalizedType !== toSym.normalizedType) {
        return {
          breaking: true,
          detail: `Type changed from '${fromSym.normalizedType}' to '${toSym.normalizedType}'`,
        };
      }
      return { breaking: false };
    }
    case 'variable': {
      if (fromSym.signatures && toSym.signatures) {
        return compareSignatureLists(fromSym.signatures, toSym.signatures);
      }
      if (fromSym.normalizedType !== toSym.normalizedType) {
        return {
          breaking: true,
          detail: `Type changed from '${fromSym.normalizedType}' to '${toSym.normalizedType}'`,
        };
      }
      return { breaking: false };
    }
    case 'namespace': {
      const fNs = fromSym.namespaceMembers ?? new Map();
      const tNs = toSym.namespaceMembers ?? new Map();
      for (const [name, fChild] of fNs) {
        const tChild = tNs.get(name);
        if (!tChild) {
          return { breaking: true, detail: `Removed namespace export '${name}'` };
        }
        const diff = compareSymbols(fChild, tChild);
        if (diff.breaking) {
          return { breaking: true, detail: `Namespace member '${name}': ${diff.detail}` };
        }
      }
      return { breaking: false };
    }
  }
}

function formatSymbolLabel(subpath: string, symbol: string): string {
  return subpath === '.' ? symbol : `${subpath}#${symbol}`;
}

export function toDefinitelyTypedName(pkgName: string): string | null {
  if (pkgName.startsWith('@types/')) return null;
  if (pkgName.startsWith('@')) {
    return `@types/${pkgName.slice(1).replace('/', '__')}`;
  }
  return `@types/${pkgName}`;
}

function resolveMatchingTypesVersion(typesPackument: Packument, targetVersion: string): string | null {
  const versions = Object.keys(typesPackument.versions ?? {});
  if (versions.length === 0) return null;

  if (Object.prototype.hasOwnProperty.call(typesPackument.versions, targetVersion)) {
    return targetVersion;
  }

  const coerced = semver.valid(targetVersion) ?? semver.coerce(targetVersion)?.version;
  if (!coerced) return null;
  const major = semver.major(coerced);
  const minor = semver.minor(coerced);

  return (
    semver.maxSatisfying(versions, `${major}.${minor}.x`) ??
    semver.maxSatisfying(versions, `${major}.x`) ??
    null
  );
}

/**
 * Tool 2: Scans `cwd` for actual imports/usages of `package`, compares exported `.d.ts`
 * public API surfaces between `fromVersion` and `toVersion`, and returns only breaking
 * changes touching symbols the repo actually uses.
 */
export async function diffUsedApi(
  input: DiffUsedApiInput,
  options: PeerproofOptions = {},
): Promise<DiffUsedApiOutput> {
  const limits = resolveLimits(options.limits);
  const warnings: string[] = [];

  const scan = await scanPackageUsages(input.cwd, input.package, limits);
  if (scan.truncated) {
    warnings.push(`File scan capped at ${limits.maxScannedFiles} files.`);
  }

  const allUsedSet = new Set<string>();
  for (const u of scan.usages) {
    allUsedSet.add(formatSymbolLabel(u.subpath, u.symbol));
  }
  const allUsedSymbols = [...allUsedSet].sort((a, b) => a.localeCompare(b));
  let truncated = scan.truncated;

  if (allUsedSymbols.length > limits.maxUsedSymbols) {
    truncated = true;
  }
  const usedSymbols = allUsedSymbols.slice(0, limits.maxUsedSymbols);

  if (allUsedSymbols.length === 0) {
    return {
      package: input.package,
      fromVersion: input.fromVersion,
      toVersion: input.toVersion,
      usedSymbols: [],
      breakingHits: [],
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(truncated ? { truncated } : {}),
    };
  }

  const registry = resolveRegistryClient(options);
  const packument = await registry.getPackument(input.package);
  const resolvedFrom = packument
    ? (resolveTargetVersion(packument, input.fromVersion) ?? input.fromVersion)
    : input.fromVersion;
  const resolvedTo = packument
    ? (resolveTargetVersion(packument, input.toVersion) ?? input.toVersion)
    : input.toVersion;

  const [fromTgz, toTgz] = await Promise.all([
    registry.getTarball(input.package, resolvedFrom, packument?.versions?.[resolvedFrom]?.dist?.tarball),
    registry.getTarball(input.package, resolvedTo, packument?.versions?.[resolvedTo]?.dist?.tarball),
  ]);

  if (!fromTgz || !toTgz) {
    warnings.push(
      `Missing tarball(s): ${!fromTgz ? `${input.package}@${resolvedFrom}` : ''}${!fromTgz && !toTgz ? ', ' : ''}${!toTgz ? `${input.package}@${resolvedTo}` : ''}`,
    );
    return {
      package: input.package,
      fromVersion: resolvedFrom,
      toVersion: resolvedTo,
      usedSymbols,
      breakingHits: [],
      warnings,
      ...(truncated ? { truncated } : {}),
    };
  }

  let fromSurface = extractPublicApiSurface(fromTgz);
  let toSurface = extractPublicApiSurface(toTgz);

  if (fromSurface.dtsFileCount === 0 || toSurface.dtsFileCount === 0) {
    const typesPkg = toDefinitelyTypedName(input.package);
    if (typesPkg) {
      const typesPackument = await registry.getPackument(typesPkg);
      if (typesPackument) {
        if (fromSurface.dtsFileCount === 0) {
          const typesVer = resolveMatchingTypesVersion(typesPackument, resolvedFrom);
          if (typesVer) {
            const typesTgz = await registry.getTarball(
              typesPkg,
              typesVer,
              typesPackument.versions?.[typesVer]?.dist?.tarball,
            );
            if (typesTgz) {
              const candidate = extractPublicApiSurface(typesTgz);
              if (candidate.dtsFileCount > 0) {
                fromSurface = candidate;
                warnings.push(
                  `Using ${typesPkg}@${typesVer} for ${input.package}@${resolvedFrom} declarations (package ships no .d.ts files).`,
                );
              }
            }
          }
        }
        if (toSurface.dtsFileCount === 0) {
          const typesVer = resolveMatchingTypesVersion(typesPackument, resolvedTo);
          if (typesVer) {
            const typesTgz = await registry.getTarball(
              typesPkg,
              typesVer,
              typesPackument.versions?.[typesVer]?.dist?.tarball,
            );
            if (typesTgz) {
              const candidate = extractPublicApiSurface(typesTgz);
              if (candidate.dtsFileCount > 0) {
                toSurface = candidate;
                warnings.push(
                  `Using ${typesPkg}@${typesVer} for ${input.package}@${resolvedTo} declarations (package ships no .d.ts files).`,
                );
              }
            }
          }
        }
      }
    }
  }

  if (fromSurface.dtsFileCount === 0) {
    warnings.push(`${input.package}@${resolvedFrom} ships no .d.ts declaration files.`);
  }
  if (toSurface.dtsFileCount === 0) {
    warnings.push(`${input.package}@${resolvedTo} ships no .d.ts declaration files.`);
  }

  const hits: BreakingHit[] = [];
  const seenHitKey = new Set<string>();

  function pushHit(hit: BreakingHit): void {
    const key = `${hit.file}:${hit.line}:${hit.symbol}:${hit.change}`;
    if (seenHitKey.has(key)) return;
    seenHitKey.add(key);
    hits.push(hit);
  }

  for (const usage of scan.usages) {
    const fromExports = fromSurface.getSubpathExports(usage.subpath);
    const toExports = toSurface.getSubpathExports(usage.subpath);
    const subpathLabel = usage.subpath === '.' ? undefined : usage.subpath;

    if (!fromExports && !toExports) {
      continue;
    }

    if (fromExports && !toExports) {
      pushHit({
        symbol: formatSymbolLabel(usage.subpath, usage.symbol),
        file: usage.file,
        line: usage.line,
        change: 'removed',
        detail: `subpath '${usage.subpath}' removed in ${resolvedTo}`,
        ...(subpathLabel ? { subpath: subpathLabel } : {}),
      });
      continue;
    }

    if (usage.symbol === '*') {
      if (fromExports && toExports) {
        for (const [symName, fSym] of fromExports) {
          const tSym = toExports.get(symName);
          if (!tSym) {
            pushHit({
              symbol: formatSymbolLabel(usage.subpath, symName),
              file: usage.file,
              line: usage.line,
              change: 'removed',
              detail: `removed in ${resolvedTo}`,
              ...(subpathLabel ? { subpath: subpathLabel } : {}),
            });
          } else {
            const cmp = compareSymbols(fSym, tSym);
            if (cmp.breaking) {
              pushHit({
                symbol: formatSymbolLabel(usage.subpath, symName),
                file: usage.file,
                line: usage.line,
                change: 'signature',
                detail: cmp.detail,
                ...(subpathLabel ? { subpath: subpathLabel } : {}),
              });
            }
          }
        }
      }
      continue;
    }

    const fromSym = fromExports?.get(usage.symbol);
    const toSym = toExports?.get(usage.symbol);
    if (!fromSym) continue;

    if (!toSym) {
      pushHit({
        symbol: formatSymbolLabel(usage.subpath, usage.symbol),
        file: usage.file,
        line: usage.line,
        change: 'removed',
        detail: `removed in ${resolvedTo}`,
        ...(subpathLabel ? { subpath: subpathLabel } : {}),
      });
      continue;
    }

    const cmp = compareSymbols(fromSym, toSym);
    if (cmp.breaking) {
      pushHit({
        symbol: formatSymbolLabel(usage.subpath, usage.symbol),
        file: usage.file,
        line: usage.line,
        change: 'signature',
        detail: cmp.detail,
        ...(subpathLabel ? { subpath: subpathLabel } : {}),
      });
    }
  }

  hits.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    return a.symbol.localeCompare(b.symbol);
  });

  if (hits.length > limits.maxBreakingHits) {
    truncated = true;
  }

  return {
    package: input.package,
    fromVersion: resolvedFrom,
    toVersion: resolvedTo,
    usedSymbols,
    breakingHits: hits.slice(0, limits.maxBreakingHits),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(truncated ? { truncated } : {}),
  };
}
