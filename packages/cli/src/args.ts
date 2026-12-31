export type CliCommand =
  | 'mcp'
  | 'report'
  | 'check'
  | 'diff'
  | 'plan'
  | 'help'
  | 'version';

export interface ParsedArgs {
  command: CliCommand;
  json: boolean;
  cwd: string;
  fixtures?: string;
  cacheDir?: string;
  nodeVersion?: string;
  packageName?: string;
  targetVersion?: string;
  fromVersion?: string;
  toVersion?: string;
  error?: string;
}

/**
 * Splits `<pkg>@<version>` while preserving scoped package names like `@scope/pkg@2.0.0`.
 */
export function parsePackageSpec(spec: string): { packageName: string; version?: string } {
  const atIndex = spec.lastIndexOf('@');
  if (atIndex > 0) {
    return {
      packageName: spec.slice(0, atIndex),
      version: spec.slice(atIndex + 1) || undefined,
    };
  }
  return { packageName: spec };
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  let json = false;
  let mcp = false;
  let help = false;
  let versionFlag = false;
  let cwd = process.cwd();
  let fixtures: string | undefined;
  let cacheDir: string | undefined;
  let nodeVersion: string | undefined;
  let packageFlag: string | undefined;
  let targetFlag: string | undefined;
  let fromFlag: string | undefined;
  let toFlag: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--mcp') {
      mcp = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--version' || arg === '-v') {
      versionFlag = true;
    } else if (arg === '--cwd') {
      cwd = argv[++i] ?? '';
    } else if (arg.startsWith('--cwd=')) {
      cwd = arg.slice('--cwd='.length);
    } else if (arg === '--fixtures') {
      fixtures = argv[++i];
    } else if (arg.startsWith('--fixtures=')) {
      fixtures = arg.slice('--fixtures='.length);
    } else if (arg === '--cache-dir') {
      cacheDir = argv[++i];
    } else if (arg.startsWith('--cache-dir=')) {
      cacheDir = arg.slice('--cache-dir='.length);
    } else if (arg === '--node-version') {
      nodeVersion = argv[++i];
    } else if (arg.startsWith('--node-version=')) {
      nodeVersion = arg.slice('--node-version='.length);
    } else if (arg === '--package') {
      packageFlag = argv[++i];
    } else if (arg.startsWith('--package=')) {
      packageFlag = arg.slice('--package='.length);
    } else if (arg === '--target') {
      targetFlag = argv[++i];
    } else if (arg.startsWith('--target=')) {
      targetFlag = arg.slice('--target='.length);
    } else if (arg === '--from') {
      fromFlag = argv[++i];
    } else if (arg.startsWith('--from=')) {
      fromFlag = arg.slice('--from='.length);
    } else if (arg === '--to') {
      toFlag = argv[++i];
    } else if (arg.startsWith('--to=')) {
      toFlag = arg.slice('--to='.length);
    } else if (arg.startsWith('-')) {
      return { command: 'help', json, cwd, error: `Unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }

  if (mcp) {
    return { command: 'mcp', json, cwd, fixtures, cacheDir, nodeVersion };
  }
  if (help) {
    return { command: 'help', json, cwd, fixtures, cacheDir, nodeVersion };
  }
  if (versionFlag && positionals.length === 0) {
    return { command: 'version', json, cwd, fixtures, cacheDir, nodeVersion };
  }
  if (positionals.length === 0) {
    return { command: 'help', json, cwd, fixtures, cacheDir, nodeVersion };
  }

  const rawCmd = positionals[0];
  let rest = positionals.slice(1);
  let command: CliCommand;

  if (rawCmd === 'check' || rawCmd === 'check-upgrade-compat' || rawCmd === 'check_upgrade_compat') {
    command = 'check';
  } else if (rawCmd === 'diff' || rawCmd === 'diff-used-api' || rawCmd === 'diff_used_api') {
    command = 'diff';
  } else if (rawCmd === 'plan' || rawCmd === 'minimal-bump-plan' || rawCmd === 'minimal_bump_plan') {
    command = 'plan';
  } else if (rawCmd === 'report' || rawCmd === 'audit') {
    command = 'report';
  } else if (parsePackageSpec(rawCmd).version) {
    // Shorthand: `peerproof <package>@<targetVersion>` runs check + diff + plan together
    command = 'report';
    rest = positionals;
  } else {
    return { command: 'help', json, cwd, error: `Unknown command: ${rawCmd}` };
  }

  if (command === 'check' || command === 'plan' || command === 'report') {
    let packageName = packageFlag;
    let targetVersion = targetFlag;
    if (!packageName && rest[0]) {
      const parsed = parsePackageSpec(rest[0]);
      packageName = parsed.packageName;
      targetVersion = targetVersion ?? parsed.version ?? rest[1];
    } else if (!targetVersion && rest[0]) {
      targetVersion = rest[0];
    }

    if (!packageName || !targetVersion) {
      const usagePrefix = command === 'report' ? 'peerproof' : `peerproof ${command}`;
      return {
        command,
        json,
        cwd,
        fixtures,
        cacheDir,
        nodeVersion,
        error: `Usage: ${usagePrefix} <package>@<targetVersion> [--cwd <dir>] [--json]`,
      };
    }

    return {
      command,
      json,
      cwd,
      fixtures,
      cacheDir,
      nodeVersion,
      packageName,
      targetVersion,
      ...(command === 'report' && fromFlag ? { fromVersion: fromFlag } : {}),
    };
  }

  // diff
  let packageName = packageFlag ?? rest[0];
  let fromVersion = fromFlag;
  let toVersion = toFlag;

  if (!packageFlag && rest.length >= 3) {
    fromVersion = fromVersion ?? rest[1];
    toVersion = toVersion ?? rest[2];
  } else if (!packageFlag && rest.length === 2) {
    // Allow `peerproof diff <pkg> <toVersion>` and infer fromVersion from lockfile
    toVersion = toVersion ?? rest[1];
  }

  if (!packageName || !toVersion) {
    return {
      command: 'diff',
      json,
      cwd,
      fixtures,
      cacheDir,
      nodeVersion,
      error: 'Usage: peerproof diff <package> <fromVersion> <toVersion> [--cwd <dir>] [--json]',
    };
  }

  return {
    command: 'diff',
    json,
    cwd,
    fixtures,
    cacheDir,
    nodeVersion,
    packageName,
    fromVersion,
    toVersion,
  };
}
