import type {
  CheckUpgradeCompatOutput,
  DiffUsedApiOutput,
  MinimalBumpPlanOutput,
} from '@peerproof/core';

export function formatCompatReport(result: CheckUpgradeCompatOutput): string {
  const lines: string[] = [];
  const header = `Compatibility: ${result.status.toUpperCase()} (${result.package} ${result.currentVersion ?? 'none'} -> ${result.resolvedTargetVersion ?? result.targetVersion})`;
  lines.push(header);

  if (result.blockers.length > 0) {
    lines.push('', 'Blockers:');
    for (const b of result.blockers) {
      lines.push(`  - [${b.kind}] ${b.reason}`);
    }
  }

  if (result.peerConflicts.length > 0) {
    lines.push('', 'Peer conflicts:');
    for (const p of result.peerConflicts) {
      const optLabel = p.optional ? ' (optional)' : '';
      lines.push(`  - [${p.direction}${optLabel}] ${p.reason}`);
    }
  }

  if (result.blockers.length === 0 && result.peerConflicts.length === 0) {
    lines.push('  No blockers or peer conflicts found.');
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of result.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (result.truncated) {
    lines.push('', 'Note: output was truncated to stay within configured bounds.');
  }

  return lines.join('\n') + '\n';
}

export function formatDiffReport(result: DiffUsedApiOutput): string {
  const lines: string[] = [];
  lines.push(
    `Used API diff: ${result.package} ${result.fromVersion} -> ${result.toVersion} (${result.usedSymbols.length} used symbol(s), ${result.breakingHits.length} breaking hit(s))`,
  );

  if (result.usedSymbols.length > 0) {
    lines.push(`Used symbols: ${result.usedSymbols.join(', ')}`);
  }

  if (result.breakingHits.length > 0) {
    lines.push('', 'Breaking hits:');
    for (const h of result.breakingHits) {
      const detail = h.detail ? ` — ${h.detail}` : '';
      lines.push(`  - ${h.file}:${h.line} [${h.change}] ${h.symbol}${detail}`);
    }
  } else {
    lines.push('  No breaking changes affect symbols used in this repo.');
  }

  if (result.warnings && result.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of result.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (result.truncated) {
    lines.push('', 'Note: output was truncated to stay within configured bounds.');
  }

  return lines.join('\n') + '\n';
}

export function formatPlanReport(result: MinimalBumpPlanOutput): string {
  const lines: string[] = [];
  lines.push(`Minimal bump plan: ${result.feasible ? 'FEASIBLE' : 'INFEASIBLE'}`);

  if (result.bumps.length > 0) {
    lines.push('', 'Recommended bumps:');
    for (const b of result.bumps) {
      lines.push(`  - ${b.package}: ${b.from} -> ${b.to}`);
    }
  }

  if (result.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const n of result.notes) {
      lines.push(`  - ${n}`);
    }
  }

  if (result.truncated) {
    lines.push('', 'Note: output was truncated to stay within configured bounds.');
  }

  return lines.join('\n') + '\n';
}

export function formatHelpText(): string {
  return [
    'peerproof - strictly read-only npm/TypeScript upgrade compatibility & breaking-API diff tool',
    '',
    'Usage:',
    '  peerproof check <package>@<targetVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof diff <package> <fromVersion> <toVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof plan <package>@<targetVersion> [--cwd <dir>] [--json] [--fixtures <dir>]',
    '  peerproof --mcp [--fixtures <dir>] [--cache-dir <dir>]',
    '',
    'Aliases:',
    '  check | check-upgrade-compat | check_upgrade_compat',
    '  diff  | diff-used-api        | diff_used_api',
    '  plan  | minimal-bump-plan    | minimal_bump_plan',
    '',
  ].join('\n');
}
