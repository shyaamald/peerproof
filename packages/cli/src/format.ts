import type {
  BreakingHit,
  CheckUpgradeCompatOutput,
  DiffUsedApiOutput,
  MinimalBumpPlanOutput,
} from '@peerproof/core';

export interface UnifiedReport {
  compat: CheckUpgradeCompatOutput;
  diff: DiffUsedApiOutput | null;
  plan: MinimalBumpPlanOutput | null;
}

interface Palette {
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
  bold: (s: string) => string;
  dim: (s: string) => string;
}

function makePalette(useColor: boolean): Palette {
  const wrap = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
    bold: wrap('1'),
    dim: wrap('2'),
  };
}

function stripSubpathPrefix(symbol: string, subpath?: string): string {
  if (subpath && symbol.startsWith(`${subpath}#`)) {
    return symbol.slice(subpath.length + 1);
  }
  const hashIdx = symbol.indexOf('#');
  return hashIdx !== -1 ? symbol.slice(hashIdx + 1) : symbol;
}

function formatConflictRowsWithVersions(
  compat: CheckUpgradeCompatOutput,
  c: Palette,
): string[] {
  const targetVer = compat.resolvedTargetVersion ?? compat.targetVersion;
  const rows = compat.peerConflicts.map((p) => {
    let src = p.sourcePackage;
    if (p.direction === 'target_requires_local' && p.sourcePackage === compat.package) {
      src = `${p.sourcePackage}@${targetVer}`;
    } else {
      const match = p.reason.match(/^([^ ]+@[^ ]+)\s+requires\s+peer/);
      if (match) src = match[1];
    }
    const opt = p.optional ? ' (optional)' : '';
    const need = `needs ${p.peerPackage} ${p.requiredRange}${opt}`;
    const right =
      p.direction === 'target_requires_local'
        ? `(you have ${p.resolvedVersion ?? 'none'})`
        : `(target is ${p.resolvedVersion ?? 'none'})`;
    return { src, need, right };
  });

  if (rows.length === 0) return [];
  const srcW = Math.max(...rows.map((r) => r.src.length));
  const needW = Math.max(...rows.map((r) => r.need.length));
  return rows.map(
    (r) => `${r.src.padEnd(srcW)}  ${r.need.padEnd(needW)}  ${c.dim(r.right)}`,
  );
}

function formatGroupedHitLines(
  hits: BreakingHit[],
  pkgName: string,
  toVersion: string,
  c: Palette,
): { lines: string[]; fileCount: number } {
  const byFile = new Map<string, BreakingHit[]>();
  for (const hit of hits) {
    const list = byFile.get(hit.file) ?? [];
    list.push(hit);
    byFile.set(hit.file, list);
  }

  // Compute column widths across all files so every row lines up cleanly
  const allPrepared = hits.map((h) => {
    const lineLabel = `L${h.line}`;
    const sym = stripSubpathPrefix(h.symbol, h.subpath);
    let reason = h.detail ?? (h.change === 'removed' ? `removed in ${toVersion}` : 'signature changed');
    if (h.subpath) {
      const subClean = h.subpath.replace(/^\.\//, '');
      reason = `${reason} (from ${pkgName}/${subClean})`;
    }
    return { file: h.file, lineLabel, sym, reason };
  });

  const lineW = Math.max(...allPrepared.map((p) => p.lineLabel.length));
  const symW = Math.max(...allPrepared.map((p) => p.sym.length));

  const lines: string[] = [];
  for (const file of byFile.keys()) {
    lines.push(c.bold(file));
    for (const p of allPrepared) {
      if (p.file !== file) continue;
      lines.push(`  ${c.dim(p.lineLabel.padEnd(lineW))}  ${c.cyan(p.sym.padEnd(symW))}  ${p.reason}`);
    }
  }

  return { lines, fileCount: byFile.size };
}

function formatBumpRows(plan: MinimalBumpPlanOutput, c: Palette): string[] {
  if (plan.bumps.length === 0) return [];
  const pkgW = Math.max(...plan.bumps.map((b) => b.package.length));
  return plan.bumps.map((b) => {
    const fromLabel = b.from === 'none' ? '(install)' : b.from;
    return `${b.package.padEnd(pkgW)}  ${c.dim(fromLabel)} ${c.dim('→')} ${c.green(b.to)}`;
  });
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

export function formatUnifiedReport(report: UnifiedReport, useColor = false): string {
  const { compat, diff, plan } = report;
  const c = makePalette(useColor);
  const lines: string[] = [];
  const pipe = c.dim('│');
  const fromLabel = diff?.fromVersion ?? compat.currentVersion ?? 'none';
  const toLabel = compat.resolvedTargetVersion ?? compat.targetVersion;

  lines.push(`${c.dim('┌')}  ${c.bold('peerproof')} ${c.dim('·')} ${c.bold(compat.package)} ${fromLabel} → ${toLabel}`);

  // Section 1: Peer conflicts & blockers
  lines.push(pipe);
  const conflictCount = compat.peerConflicts.length;
  const blockerCount = compat.blockers.length;
  const totalCompatIssues = conflictCount + blockerCount;

  if (compat.status === 'unknown') {
    lines.push(`${c.dim('├─')} ${c.yellow('?')} ${c.bold('COMPATIBILITY UNKNOWN')}`);
    for (const b of compat.blockers) {
      lines.push(`${pipe}    ${b.reason}`);
    }
  } else if (totalCompatIssues === 0) {
    lines.push(`${c.dim('├─')} ${c.green('✓')} ${c.bold('COMPATIBLE')} ${c.dim('(no peer or engine conflicts)')}`);
  } else {
    const heading =
      blockerCount > 0 && conflictCount > 0
        ? `BLOCKERS & CONFLICTS (${totalCompatIssues})`
        : blockerCount > 0
          ? `BLOCKERS (${blockerCount})`
          : `PEER CONFLICTS (${conflictCount})`;
    lines.push(`${c.dim('├─')} ${c.red('✗')} ${c.bold(heading)}`);
    for (const b of compat.blockers) {
      lines.push(`${pipe}    ${c.red(`[${b.kind}]`)} ${b.reason}`);
    }
    for (const row of formatConflictRowsWithVersions(compat, c)) {
      lines.push(`${pipe}    ${row}`);
    }
  }

  // Section 2: Breaking hits
  lines.push(pipe);
  if (!diff) {
    lines.push(`${c.dim('├─')} ${c.dim('–')} ${c.bold('API DIFF')} ${c.dim('(skipped — current version unknown; pass --from <ver>)')}`);
  } else if (diff.breakingHits.length === 0) {
    lines.push(
      `${c.dim('├─')} ${c.green('✓')} ${c.bold('NO BREAKING HITS')} ${c.dim(`(${plural(diff.usedSymbols.length, 'import')} checked)`)}`,
    );
  } else {
    const grouped = formatGroupedHitLines(diff.breakingHits, diff.package, diff.toVersion, c);
    lines.push(
      `${c.dim('├─')} ${c.red('✗')} ${c.bold('BREAKING HITS')} ${c.dim(`(${plural(diff.breakingHits.length, 'hit')} across ${plural(grouped.fileCount, 'file')} · ${plural(diff.usedSymbols.length, 'import')} checked)`)}`,
    );
    for (const l of grouped.lines) {
      lines.push(`${pipe}    ${l}`);
    }
  }

  // Section 3: Upgrade plan
  if (plan) {
    lines.push(pipe);
    if (plan.feasible) {
      const heading =
        plan.bumps.length <= 1
          ? 'UPGRADE PLAN (no companion bumps needed)'
          : `UPGRADE PLAN (${plan.bumps.length} packages to bump together)`;
      lines.push(`${c.dim('├─')} ${c.green('✓')} ${c.bold(heading)}`);
      for (const row of formatBumpRows(plan, c)) {
        lines.push(`${pipe}    ${row}`);
      }
    } else {
      lines.push(`${c.dim('├─')} ${c.red('✗')} ${c.bold('UPGRADE PLAN')} ${c.dim('(infeasible)')}`);
      const compatWarnSet = new Set(compat.warnings ?? []);
      const planReasons = plan.notes.filter((n) => !compatWarnSet.has(n));
      for (const n of planReasons) {
        lines.push(`${pipe}    ${n}`);
      }
    }
  }

  // Optional deduplicated warnings section
  const allWarnings = new Set<string>([
    ...(compat.warnings ?? []),
    ...(diff?.warnings ?? []),
  ]);
  if (allWarnings.size > 0) {
    lines.push(pipe);
    lines.push(`${c.dim('├─')} ${c.yellow('!')} ${c.bold(`WARNINGS (${allWarnings.size})`)}`);
    for (const w of allWarnings) {
      lines.push(`${pipe}    ${c.dim(w)}`);
    }
  }

  // Footer verdict
  const verdictParts: string[] = [];
  if (compat.status === 'unknown') {
    verdictParts.push('could not resolve target package/version');
  } else if (totalCompatIssues === 0) {
    verdictParts.push('no conflicts');
  } else if (plan?.feasible) {
    verdictParts.push(`${plural(totalCompatIssues, 'conflict')} (fixable)`);
  } else {
    verdictParts.push(`${plural(totalCompatIssues, 'conflict')} (blocked)`);
  }
  if (diff) {
    verdictParts.push(
      diff.breakingHits.length === 0
        ? '0 breaking hits in your code'
        : `${plural(diff.breakingHits.length, 'breaking hit')} in your code`,
    );
  }
  if (compat.truncated || diff?.truncated || plan?.truncated) {
    verdictParts.push('output truncated');
  }

  lines.push(pipe);
  lines.push(`${c.dim('└')}  ${c.bold('Verdict:')} ${verdictParts.join(c.dim(' · '))}`);
  return lines.join('\n') + '\n';
}

export function formatCompatReport(result: CheckUpgradeCompatOutput, useColor = false): string {
  const c = makePalette(useColor);
  const lines: string[] = [];
  const toLabel = result.resolvedTargetVersion ?? result.targetVersion;
  const fromLabel = result.currentVersion ?? 'none';

  if (result.status === 'compatible') {
    lines.push(`${c.green('✓')} ${c.bold('COMPATIBLE')}  ${result.package} ${fromLabel} → ${toLabel}`);
    lines.push(`  ${c.dim('No blockers or peer conflicts found.')}`);
  } else if (result.status === 'unknown') {
    lines.push(`${c.yellow('?')} ${c.bold('UNKNOWN')}  ${result.package} ${fromLabel} → ${toLabel}`);
    for (const b of result.blockers) {
      lines.push(`  ${b.reason}`);
    }
  } else {
    const total = result.blockers.length + result.peerConflicts.length;
    lines.push(`${c.red('✗')} ${c.bold(`CONFLICT`)}  ${result.package} ${fromLabel} → ${toLabel} ${c.dim(`(${plural(total, 'issue')})`)}`);
    for (const b of result.blockers) {
      lines.push(`  ${c.red(`[${b.kind}]`)} ${b.reason}`);
    }
    for (const row of formatConflictRowsWithVersions(result, c)) {
      lines.push(`  ${row}`);
    }
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push('', c.yellow('Warnings:'));
    for (const w of result.warnings) {
      lines.push(`  ${c.dim(w)}`);
    }
  }

  if (result.truncated) {
    lines.push('', c.dim('Note: output was truncated to stay within configured bounds.'));
  }

  return lines.join('\n') + '\n';
}

export function formatDiffReport(result: DiffUsedApiOutput, useColor = false): string {
  const c = makePalette(useColor);
  const lines: string[] = [];

  if (result.breakingHits.length === 0) {
    lines.push(
      `${c.green('✓')} ${c.bold('NO BREAKING HITS')}  ${result.package} ${result.fromVersion} → ${result.toVersion} ${c.dim(`(${plural(result.usedSymbols.length, 'import')} checked)`)}`,
    );
  } else {
    const grouped = formatGroupedHitLines(result.breakingHits, result.package, result.toVersion, c);
    lines.push(
      `${c.red('✗')} ${c.bold('BREAKING HITS')}  ${result.package} ${result.fromVersion} → ${result.toVersion} ${c.dim(`(${plural(result.breakingHits.length, 'hit')} across ${plural(grouped.fileCount, 'file')} · ${plural(result.usedSymbols.length, 'import')} checked)`)}`,
    );
    for (const l of grouped.lines) {
      lines.push(`  ${l}`);
    }
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push('', c.yellow('Warnings:'));
    for (const w of result.warnings) {
      lines.push(`  ${c.dim(w)}`);
    }
  }

  if (result.truncated) {
    lines.push('', c.dim('Note: output was truncated to stay within configured bounds.'));
  }

  return lines.join('\n') + '\n';
}

export function formatPlanReport(result: MinimalBumpPlanOutput, useColor = false): string {
  const c = makePalette(useColor);
  const lines: string[] = [];

  if (result.feasible) {
    const heading =
      result.bumps.length <= 1
        ? 'UPGRADE PLAN  (no companion bumps needed)'
        : `UPGRADE PLAN  (${result.bumps.length} packages to bump together)`;
    lines.push(`${c.green('✓')} ${c.bold(heading)}`);
    for (const row of formatBumpRows(result, c)) {
      lines.push(`  ${row}`);
    }
  } else {
    lines.push(`${c.red('✗')} ${c.bold('UPGRADE PLAN')}  ${c.dim('(infeasible)')}`);
  }

  const installOrExtraNotes = result.feasible
    ? result.notes.filter((n) => n.startsWith('Install ') || n.startsWith('No package-lock.json'))
    : result.notes;
  if (installOrExtraNotes.length > 0) {
    lines.push('');
    for (const n of installOrExtraNotes) {
      lines.push(`  ${c.dim(n)}`);
    }
  }

  if (result.truncated) {
    lines.push('', c.dim('Note: output was truncated to stay within configured bounds.'));
  }

  return lines.join('\n') + '\n';
}

export function formatHelpText(): string {
  return [
    'peerproof - strictly read-only npm/TypeScript upgrade compatibility & breaking-API diff tool',
    '',
    'Usage:',
    '  peerproof <package>@<targetVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof check <package>@<targetVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof diff <package> <fromVersion> <toVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof plan <package>@<targetVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof --mcp [--fixtures <dir>] [--cache-dir <dir>]',
    '',
    'Aliases:',
    '  report | audit   (same as `peerproof <package>@<targetVersion>`)',
    '  check  | check-upgrade-compat | check_upgrade_compat',
    '  diff   | diff-used-api        | diff_used_api',
    '  plan   | minimal-bump-plan    | minimal_bump_plan',
    '',
  ].join('\n');
}
