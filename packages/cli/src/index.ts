import {
  checkUpgradeCompat,
  diffUsedApi,
  loadProjectState,
  minimalBumpPlan,
  type PeerproofOptions,
} from '@peerproof/core';
import { startMcpServer } from '@peerproof/mcp';
import { parseCliArgs, parsePackageSpec } from './args.js';
import {
  formatCompatReport,
  formatDiffReport,
  formatHelpText,
  formatPlanReport,
  formatUnifiedReport,
} from './format.js';

export { parseCliArgs, parsePackageSpec } from './args.js';
export {
  formatCompatReport,
  formatDiffReport,
  formatPlanReport,
  formatUnifiedReport,
  formatHelpText,
  type UnifiedReport,
} from './format.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const DEFAULT_IO: CliIO = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

export async function runCli(
  argv: string[],
  io: CliIO = DEFAULT_IO,
  overrideOptions: PeerproofOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv);

  const options: PeerproofOptions = {
    ...overrideOptions,
    ...(parsed.fixtures ? { fixtureRegistryDir: parsed.fixtures } : {}),
    ...(parsed.cacheDir ? { cacheDir: parsed.cacheDir } : {}),
    ...(parsed.nodeVersion ? { nodeVersion: parsed.nodeVersion } : {}),
  };

  if (parsed.command === 'mcp') {
    await startMcpServer(options);
    return 0;
  }

  if (parsed.error) {
    io.stderr(`${parsed.error}\n`);
    return 1;
  }

  if (parsed.command === 'help') {
    io.stdout(formatHelpText());
    return 0;
  }

  if (parsed.command === 'version') {
    io.stdout('0.3.0\n');
    return 0;
  }

  const useColor = io === DEFAULT_IO && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

  try {
    if (parsed.command === 'report') {
      const compat = await checkUpgradeCompat(
        {
          package: parsed.packageName!,
          targetVersion: parsed.targetVersion!,
          cwd: parsed.cwd,
        },
        options,
      );
      const fromVersion = parsed.fromVersion ?? compat.currentVersion;
      const toVersion = compat.resolvedTargetVersion ?? parsed.targetVersion!;

      const [diff, plan] = await Promise.all([
        compat.status !== 'unknown' && fromVersion
          ? diffUsedApi(
              { package: parsed.packageName!, fromVersion, toVersion, cwd: parsed.cwd },
              options,
            )
          : Promise.resolve(null),
        compat.status !== 'unknown'
          ? minimalBumpPlan(
              {
                package: parsed.packageName!,
                targetVersion: parsed.targetVersion!,
                cwd: parsed.cwd,
              },
              options,
            )
          : Promise.resolve(null),
      ]);

      const report = { compat, diff, plan };
      io.stdout(
        parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatUnifiedReport(report, useColor),
      );
      return 0;
    }

    if (parsed.command === 'check') {
      const result = await checkUpgradeCompat(
        {
          package: parsed.packageName!,
          targetVersion: parsed.targetVersion!,
          cwd: parsed.cwd,
        },
        options,
      );
      io.stdout(
        parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatCompatReport(result, useColor),
      );
      return 0;
    }

    if (parsed.command === 'diff') {
      let fromVersion = parsed.fromVersion;
      if (!fromVersion) {
        const project = await loadProjectState(parsed.cwd);
        fromVersion = project.installedPackages.get(parsed.packageName!)?.version;
        if (!fromVersion) {
          io.stderr(
            `Could not infer current version for '${parsed.packageName}' in ${parsed.cwd}. Specify <fromVersion> explicitly.\n`,
          );
          return 1;
        }
      }

      const result = await diffUsedApi(
        {
          package: parsed.packageName!,
          fromVersion,
          toVersion: parsed.toVersion!,
          cwd: parsed.cwd,
        },
        options,
      );
      io.stdout(
        parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatDiffReport(result, useColor),
      );
      return 0;
    }

    if (parsed.command === 'plan') {
      const result = await minimalBumpPlan(
        {
          package: parsed.packageName!,
          targetVersion: parsed.targetVersion!,
          cwd: parsed.cwd,
        },
        options,
      );
      io.stdout(
        parsed.json ? `${JSON.stringify(result, null, 2)}\n` : formatPlanReport(result, useColor),
      );
      return 0;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}\n`);
    return 1;
  }

  return 0;
}
