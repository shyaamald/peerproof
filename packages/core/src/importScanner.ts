import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import ts from 'typescript';
import type { Limits } from './types.js';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  'out',
  '.cache',
]);

export interface SymbolUsage {
  symbol: string;
  subpath: string;
  file: string;
  line: number;
  importKind: 'named' | 'default' | 'namespace' | 'type' | 'require' | 'export';
}

export interface ScanResult {
  usages: SymbolUsage[];
  scannedFiles: number;
  truncated: boolean;
}

function toPosixRelative(cwd: string, absPath: string): string {
  return relative(cwd, absPath).split(sep).join('/');
}

function matchPackageSpecifier(specifier: string, packageName: string): string | null {
  if (specifier === packageName) return '.';
  if (specifier.startsWith(`${packageName}/`)) {
    return `./${specifier.slice(packageName.length + 1)}`;
  }
  return null;
}

function getLineNumber(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

async function collectSourceFiles(
  cwd: string,
  maxFiles: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const results: string[] = [];
  let truncated = false;

  async function walk(dir: string): Promise<void> {
    if (results.length >= maxFiles) {
      truncated = true;
      return;
    }

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (results.length >= maxFiles) {
        truncated = true;
        return;
      }

      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          await walk(join(dir, entry.name));
        }
        continue;
      }

      if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
        results.push(join(dir, entry.name));
      }
    }
  }

  await walk(cwd);
  return { files: results, truncated };
}

interface NamespaceBinding {
  subpath: string;
  importLine: number;
  importKind: SymbolUsage['importKind'];
  memberUsages: { symbol: string; line: number }[];
  hasOpaqueUse: boolean;
}

function getScriptKind(filePath: string): ts.ScriptKind {
  const ext = extname(filePath);
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function scanSourceFile(
  sourceText: string,
  absPath: string,
  relFile: string,
  packageName: string,
): SymbolUsage[] {
  const sourceFile = ts.createSourceFile(
    absPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(absPath),
  );
  const usages: SymbolUsage[] = [];
  const namespaceBindings = new Map<string, NamespaceBinding>();
  const bindingIdentifiers = new Set<ts.Node>();

  function record(
    symbol: string,
    subpath: string,
    line: number,
    importKind: SymbolUsage['importKind'],
  ): void {
    usages.push({ symbol, subpath, file: relFile, line, importKind });
  }

  function extractObjectBindingNames(
    pattern: ts.ObjectBindingPattern,
    subpath: string,
    importKind: SymbolUsage['importKind'],
  ): void {
    for (const element of pattern.elements) {
      if (element.dotDotDotToken) {
        record('*', subpath, getLineNumber(sourceFile, element), importKind);
        continue;
      }
      const propName = element.propertyName ?? element.name;
      if (ts.isIdentifier(propName)) {
        record(propName.text, subpath, getLineNumber(sourceFile, propName), importKind);
      } else if (ts.isStringLiteral(propName)) {
        record(propName.text, subpath, getLineNumber(sourceFile, propName), importKind);
      }
    }
  }

  // First pass: find imports, re-exports, require(), and dynamic import()
  function visitImports(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const subpath = matchPackageSpecifier(node.moduleSpecifier.text, packageName);
      if (subpath && node.importClause) {
        const clause = node.importClause;
        const clauseIsType = clause.isTypeOnly;

        if (clause.name) {
          record(
            'default',
            subpath,
            getLineNumber(sourceFile, clause.name),
            clauseIsType ? 'type' : 'default',
          );
          bindingIdentifiers.add(clause.name);
        }

        const bindings = clause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) {
            bindingIdentifiers.add(bindings.name);
            namespaceBindings.set(bindings.name.text, {
              subpath,
              importLine: getLineNumber(sourceFile, bindings.name),
              importKind: clauseIsType ? 'type' : 'namespace',
              memberUsages: [],
              hasOpaqueUse: false,
            });
          } else if (ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) {
              const exportedName = (el.propertyName ?? el.name).text;
              const kind: SymbolUsage['importKind'] =
                clauseIsType || el.isTypeOnly ? 'type' : 'named';
              record(exportedName, subpath, getLineNumber(sourceFile, el), kind);
              bindingIdentifiers.add(el.name);
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const subpath = matchPackageSpecifier(node.moduleSpecifier.text, packageName);
      if (subpath) {
        if (!node.exportClause) {
          record('*', subpath, getLineNumber(sourceFile, node), 'export');
        } else if (ts.isNamespaceExport(node.exportClause)) {
          record('*', subpath, getLineNumber(sourceFile, node.exportClause), 'export');
        } else if (ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            const origName = (el.propertyName ?? el.name).text;
            record(origName, subpath, getLineNumber(sourceFile, el), 'export');
          }
        }
      }
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const arg = node.arguments[0];
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;

      if ((isRequire || isDynamicImport) && ts.isStringLiteral(arg)) {
        const subpath = matchPackageSpecifier(arg.text, packageName);
        if (subpath) {
          const parent = node.parent;
          const targetNode: ts.Node = ts.isAwaitExpression(parent)
            ? ts.isParenthesizedExpression(parent.parent)
              ? parent.parent
              : parent
            : node;
          const unwrappedParent = targetNode.parent;

          if (
            ts.isPropertyAccessExpression(unwrappedParent) &&
            unwrappedParent.expression === targetNode
          ) {
            record(
              unwrappedParent.name.text,
              subpath,
              getLineNumber(sourceFile, unwrappedParent.name),
              'require',
            );
          } else if (
            ts.isElementAccessExpression(unwrappedParent) &&
            unwrappedParent.expression === targetNode &&
            ts.isStringLiteral(unwrappedParent.argumentExpression)
          ) {
            record(
              unwrappedParent.argumentExpression.text,
              subpath,
              getLineNumber(sourceFile, unwrappedParent.argumentExpression),
              'require',
            );
          } else if (ts.isVariableDeclaration(unwrappedParent)) {
            if (ts.isObjectBindingPattern(unwrappedParent.name)) {
              extractObjectBindingNames(unwrappedParent.name, subpath, 'require');
            } else if (ts.isIdentifier(unwrappedParent.name)) {
              bindingIdentifiers.add(unwrappedParent.name);
              namespaceBindings.set(unwrappedParent.name.text, {
                subpath,
                importLine: getLineNumber(sourceFile, unwrappedParent.name),
                importKind: 'require',
                memberUsages: [],
                hasOpaqueUse: false,
              });
            }
          }
        }
      }
    }

    ts.forEachChild(node, visitImports);
  }

  visitImports(sourceFile);

  // Second pass: resolve member accesses on namespace/require/dynamic-import bindings
  if (namespaceBindings.size > 0) {
    function visitNamespaceUses(node: ts.Node): void {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
        const binding = namespaceBindings.get(node.expression.text);
        if (binding) {
          binding.memberUsages.push({
            symbol: node.name.text,
            line: getLineNumber(sourceFile, node.name),
          });
          return;
        }
      }

      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ts.isStringLiteral(node.argumentExpression)
      ) {
        const binding = namespaceBindings.get(node.expression.text);
        if (binding) {
          binding.memberUsages.push({
            symbol: node.argumentExpression.text,
            line: getLineNumber(sourceFile, node.argumentExpression),
          });
          return;
        }
      }

      if (ts.isQualifiedName(node) && ts.isIdentifier(node.left)) {
        const binding = namespaceBindings.get(node.left.text);
        if (binding) {
          binding.memberUsages.push({
            symbol: node.right.text,
            line: getLineNumber(sourceFile, node.right),
          });
          return;
        }
      }

      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        ts.isIdentifier(node.initializer) &&
        ts.isObjectBindingPattern(node.name)
      ) {
        const binding = namespaceBindings.get(node.initializer.text);
        if (binding) {
          for (const el of node.name.elements) {
            if (el.dotDotDotToken) {
              binding.hasOpaqueUse = true;
              continue;
            }
            const propName = el.propertyName ?? el.name;
            if (ts.isIdentifier(propName) || ts.isStringLiteral(propName)) {
              binding.memberUsages.push({
                symbol: propName.text,
                line: getLineNumber(sourceFile, propName),
              });
            }
          }
          return;
        }
      }

      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const binding = namespaceBindings.get(node.expression.text);
        if (binding && binding.importKind === 'require') {
          binding.memberUsages.push({
            symbol: 'default',
            line: getLineNumber(sourceFile, node.expression),
          });
        }
      }

      if (ts.isIdentifier(node) && !bindingIdentifiers.has(node)) {
        const binding = namespaceBindings.get(node.text);
        if (binding) {
          const parent = node.parent;
          const isHandled =
            (ts.isPropertyAccessExpression(parent) && parent.expression === node) ||
            (ts.isElementAccessExpression(parent) && parent.expression === node) ||
            (ts.isQualifiedName(parent) && parent.left === node) ||
            (ts.isVariableDeclaration(parent) && parent.initializer === node) ||
            (ts.isCallExpression(parent) &&
              parent.expression === node &&
              binding.importKind === 'require');
          if (!isHandled) {
            binding.hasOpaqueUse = true;
          }
        }
      }

      ts.forEachChild(node, visitNamespaceUses);
    }

    visitNamespaceUses(sourceFile);

    for (const binding of namespaceBindings.values()) {
      for (const m of binding.memberUsages) {
        record(m.symbol, binding.subpath, m.line, binding.importKind);
      }
      if (binding.memberUsages.length === 0 || binding.hasOpaqueUse) {
        record('*', binding.subpath, binding.importLine, binding.importKind);
      }
    }
  }

  return usages;
}

/**
 * Scans `cwd` strictly read-only for imports, re-exports, `require()`, and dynamic `import()`
 * usages of `packageName` (including subpath imports like `pkg/sub`).
 */
export async function scanPackageUsages(
  cwd: string,
  packageName: string,
  limits: Limits,
): Promise<ScanResult> {
  const { files, truncated } = await collectSourceFiles(cwd, limits.maxScannedFiles);
  const usages: SymbolUsage[] = [];

  for (const absPath of files) {
    let sourceText: string;
    try {
      sourceText = await readFile(absPath, 'utf8');
    } catch {
      continue;
    }
    // Fast skip before invoking TS parser
    if (!sourceText.includes(packageName)) continue;
    const relFile = toPosixRelative(cwd, absPath);
    usages.push(...scanSourceFile(sourceText, absPath, relFile, packageName));
  }

  usages.sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.line !== b.line) return a.line - b.line;
    if (a.subpath !== b.subpath) return a.subpath.localeCompare(b.subpath);
    return a.symbol.localeCompare(b.symbol);
  });

  return { usages, scannedFiles: files.length, truncated };
}
