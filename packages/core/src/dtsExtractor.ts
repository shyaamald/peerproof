import { posix } from 'node:path';
import ts from 'typescript';
import { extractTarGzFiles } from './tar.js';
import type { PackumentVersion } from './types.js';

export interface TypeParamDescriptor {
  requiredCount: number;
  totalCount: number;
  constraints: string[];
}

export interface ParamDescriptor {
  type: string;
  optional: boolean;
  rest: boolean;
}

export interface FunctionSignatureDescriptor {
  typeParams: TypeParamDescriptor;
  params: ParamDescriptor[];
  returnType: string;
}

export interface MemberDescriptor {
  name: string;
  type: string;
  optional: boolean;
  readonly: boolean;
  isMethod: boolean;
  signatures?: FunctionSignatureDescriptor[];
}

export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'variable'
  | 'namespace';

export interface ExportedSymbol {
  name: string;
  kind: SymbolKind;
  typeParams?: TypeParamDescriptor;
  signatures?: FunctionSignatureDescriptor[];
  constructors?: FunctionSignatureDescriptor[];
  members?: Map<string, MemberDescriptor>;
  enumMembers?: Map<string, string | null>;
  namespaceMembers?: Map<string, ExportedSymbol>;
  isAbstract?: boolean;
  normalizedType?: string;
  unionMembers?: string[];
  objectMembers?: Map<string, MemberDescriptor>;
}

export interface PublicApiSurface {
  hasExportsField: boolean;
  dtsFileCount: number;
  availableSubpaths: Set<string>;
  getSubpathExports(subpath: string): Map<string, ExportedSymbol> | null;
}

const DTS_EXTENSIONS = ['.d.ts', '.d.mts', '.d.cts'];

function isDtsFile(relPath: string): boolean {
  return DTS_EXTENSIONS.some((ext) => relPath.endsWith(ext));
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),:;<>|&[\]{}])\s*/g, '$1')
    .replace(/;}/g, '}')
    .trim();
}

function printNode(node: ts.Node | undefined, sourceFile: ts.SourceFile): string {
  if (!node) return 'any';
  return normalizeWhitespace(node.getText(sourceFile));
}

function extractTypeParams(
  typeParameters: ts.NodeArray<ts.TypeParameterDeclaration> | undefined,
  sourceFile: ts.SourceFile,
): TypeParamDescriptor {
  if (!typeParameters || typeParameters.length === 0) {
    return { requiredCount: 0, totalCount: 0, constraints: [] };
  }
  let requiredCount = 0;
  const constraints: string[] = [];
  for (const tp of typeParameters) {
    if (!tp.default) requiredCount++;
    constraints.push(tp.constraint ? printNode(tp.constraint, sourceFile) : '');
  }
  return {
    requiredCount,
    totalCount: typeParameters.length,
    constraints,
  };
}

function extractParams(
  parameters: ts.NodeArray<ts.ParameterDeclaration>,
  sourceFile: ts.SourceFile,
): ParamDescriptor[] {
  return parameters.map((p) => ({
    // Parameter names intentionally omitted so renames are never flagged as breaking
    type: p.type ? printNode(p.type, sourceFile) : 'any',
    optional: Boolean(p.questionToken || p.initializer),
    rest: Boolean(p.dotDotDotToken),
  }));
}

function extractSignature(
  node:
    | ts.FunctionDeclaration
    | ts.MethodSignature
    | ts.MethodDeclaration
    | ts.ConstructorDeclaration
    | ts.ConstructSignatureDeclaration
    | ts.CallSignatureDeclaration
    | ts.FunctionTypeNode,
  sourceFile: ts.SourceFile,
): FunctionSignatureDescriptor {
  const returnTypeNode = ts.isConstructorDeclaration(node) ? undefined : node.type;
  return {
    typeParams: extractTypeParams(node.typeParameters, sourceFile),
    params: extractParams(node.parameters, sourceFile),
    returnType: returnTypeNode
      ? printNode(returnTypeNode, sourceFile)
      : ts.isConstructorDeclaration(node)
        ? 'instance'
        : 'any',
  };
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === kind));
}

function getPropertyNameText(name: ts.PropertyName, sourceFile: ts.SourceFile): string | null {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return normalizeWhitespace(name.getText(sourceFile));
}

function extractObjectMembers(
  members: ts.NodeArray<ts.TypeElement>,
  sourceFile: ts.SourceFile,
): Map<string, MemberDescriptor> {
  const map = new Map<string, MemberDescriptor>();
  for (const member of members) {
    if (ts.isPropertySignature(member) && member.name) {
      const name = getPropertyNameText(member.name, sourceFile);
      if (!name) continue;
      map.set(name, {
        name,
        type: member.type ? printNode(member.type, sourceFile) : 'any',
        optional: Boolean(member.questionToken),
        readonly: hasModifier(member, ts.SyntaxKind.ReadonlyKeyword),
        isMethod: false,
      });
    } else if (ts.isMethodSignature(member) && member.name) {
      const name = getPropertyNameText(member.name, sourceFile);
      if (!name) continue;
      const sig = extractSignature(member, sourceFile);
      const existing = map.get(name);
      if (existing && existing.signatures) {
        existing.signatures.push(sig);
      } else {
        map.set(name, {
          name,
          type: 'method',
          optional: Boolean(member.questionToken),
          readonly: false,
          isMethod: true,
          signatures: [sig],
        });
      }
    }
  }
  return map;
}

function extractClassMembers(
  node: ts.ClassDeclaration,
  sourceFile: ts.SourceFile,
): { constructors: FunctionSignatureDescriptor[]; members: Map<string, MemberDescriptor> } {
  const constructors: FunctionSignatureDescriptor[] = [];
  const members = new Map<string, MemberDescriptor>();

  for (const member of node.members) {
    if (
      hasModifier(member, ts.SyntaxKind.PrivateKeyword) ||
      (member.name && ts.isPrivateIdentifier(member.name))
    ) {
      continue;
    }

    if (ts.isConstructorDeclaration(member)) {
      constructors.push(extractSignature(member, sourceFile));
      continue;
    }

    const isStatic = hasModifier(member, ts.SyntaxKind.StaticKeyword);
    const prefix = isStatic ? 'static:' : '';

    if (ts.isPropertyDeclaration(member) && member.name) {
      const rawName = getPropertyNameText(member.name, sourceFile);
      if (!rawName) continue;
      const name = `${prefix}${rawName}`;
      members.set(name, {
        name,
        type: member.type ? printNode(member.type, sourceFile) : 'any',
        optional: Boolean(member.questionToken),
        readonly: hasModifier(member, ts.SyntaxKind.ReadonlyKeyword),
        isMethod: false,
      });
    } else if (ts.isMethodDeclaration(member) && member.name) {
      const rawName = getPropertyNameText(member.name, sourceFile);
      if (!rawName) continue;
      const name = `${prefix}${rawName}`;
      const sig = extractSignature(member, sourceFile);
      const existing = members.get(name);
      if (existing && existing.signatures) {
        existing.signatures.push(sig);
      } else {
        members.set(name, {
          name,
          type: 'method',
          optional: Boolean(member.questionToken),
          readonly: false,
          isMethod: true,
          signatures: [sig],
        });
      }
    }
  }

  return { constructors, members };
}

function extractTopLevelDeclarations(
  statements: ts.NodeArray<ts.Statement>,
  sourceFile: ts.SourceFile,
): {
  locals: Map<string, ExportedSymbol>;
  exported: Map<string, ExportedSymbol>;
  defaultExport: ExportedSymbol | null;
} {
  const locals = new Map<string, ExportedSymbol>();
  const exported = new Map<string, ExportedSymbol>();
  let defaultExport: ExportedSymbol | null = null;

  function register(
    sym: ExportedSymbol,
    isExported: boolean,
    isDefault: boolean,
  ): void {
    const existingLocal = locals.get(sym.name);
    if (
      existingLocal &&
      existingLocal.kind === 'function' &&
      sym.kind === 'function' &&
      existingLocal.signatures &&
      sym.signatures
    ) {
      existingLocal.signatures.push(...sym.signatures);
    } else if (
      existingLocal &&
      existingLocal.kind === 'interface' &&
      sym.kind === 'interface' &&
      existingLocal.members &&
      sym.members
    ) {
      for (const [k, v] of sym.members) existingLocal.members.set(k, v);
    } else {
      locals.set(sym.name, sym);
    }

    const stored = locals.get(sym.name)!;
    if (isExported) {
      exported.set(sym.name, stored);
    }
    if (isDefault) {
      defaultExport = stored;
    }
  }

  for (const stmt of statements) {
    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '');
      if (!name) continue;
      register(
        {
          name,
          kind: 'function',
          signatures: [extractSignature(stmt, sourceFile)],
        },
        isExported,
        isDefault,
      );
    } else if (ts.isInterfaceDeclaration(stmt)) {
      register(
        {
          name: stmt.name.text,
          kind: 'interface',
          typeParams: extractTypeParams(stmt.typeParameters, sourceFile),
          members: extractObjectMembers(stmt.members, sourceFile),
        },
        isExported,
        isDefault,
      );
    } else if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? 'default' : '');
      if (!name) continue;
      const { constructors, members } = extractClassMembers(stmt, sourceFile);
      register(
        {
          name,
          kind: 'class',
          isAbstract: hasModifier(stmt, ts.SyntaxKind.AbstractKeyword),
          typeParams: extractTypeParams(stmt.typeParameters, sourceFile),
          constructors,
          members,
        },
        isExported,
        isDefault,
      );
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const sym: ExportedSymbol = {
        name: stmt.name.text,
        kind: 'type',
        typeParams: extractTypeParams(stmt.typeParameters, sourceFile),
        normalizedType: printNode(stmt.type, sourceFile),
      };
      if (ts.isTypeLiteralNode(stmt.type)) {
        sym.objectMembers = extractObjectMembers(stmt.type.members, sourceFile);
      } else if (ts.isUnionTypeNode(stmt.type)) {
        sym.unionMembers = stmt.type.types.map((t) => printNode(t, sourceFile));
      }
      register(sym, isExported, isDefault);
    } else if (ts.isEnumDeclaration(stmt)) {
      const enumMembers = new Map<string, string | null>();
      for (const m of stmt.members) {
        const mName = getPropertyNameText(m.name, sourceFile);
        if (!mName) continue;
        enumMembers.set(mName, m.initializer ? printNode(m.initializer, sourceFile) : null);
      }
      register(
        {
          name: stmt.name.text,
          kind: 'enum',
          enumMembers,
        },
        isExported,
        isDefault,
      );
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const sym: ExportedSymbol = {
          name: decl.name.text,
          kind: 'variable',
          normalizedType: decl.type ? printNode(decl.type, sourceFile) : 'any',
        };
        if (decl.type && ts.isFunctionTypeNode(decl.type)) {
          sym.signatures = [extractSignature(decl.type, sourceFile)];
        }
        register(sym, isExported, isDefault);
      }
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      const innerStmts =
        stmt.body && ts.isModuleBlock(stmt.body) ? stmt.body.statements : undefined;
      const nsMembers = new Map<string, ExportedSymbol>();
      if (innerStmts) {
        const inner = extractTopLevelDeclarations(innerStmts, sourceFile);
        if (hasModifier(stmt, ts.SyntaxKind.DeclareKeyword)) {
          // Inside an ambient `declare namespace`, top-level declarations are implicitly exported
          for (const [k, v] of inner.locals) nsMembers.set(k, v);
        }
        for (const [k, v] of inner.exported) nsMembers.set(k, v);
      }
      register(
        {
          name: stmt.name.text,
          kind: 'namespace',
          namespaceMembers: nsMembers,
        },
        isExported,
        isDefault,
      );
    }
  }

  return { locals, exported, defaultExport };
}

function resolveRelativeDts(
  fromFile: string,
  specifier: string,
  dtsFiles: Map<string, string>,
): string | null {
  if (!specifier.startsWith('.')) return null;
  const dir = posix.dirname(fromFile);
  const joined = posix.normalize(posix.join(dir, specifier));

  const candidates = [joined];
  if (/\.(js|mjs|cjs)$/.test(joined)) {
    const base = joined.replace(/\.(js|mjs|cjs)$/, '');
    candidates.push(`${base}.d.ts`, `${base}.d.mts`, `${base}.d.cts`);
  } else {
    candidates.push(
      `${joined}.d.ts`,
      `${joined}.d.mts`,
      `${joined}.d.cts`,
      `${joined}/index.d.ts`,
      `${joined}/index.d.mts`,
      `${joined}/index.d.cts`,
    );
  }

  for (const candidate of candidates) {
    if (dtsFiles.has(candidate)) return candidate;
  }
  return null;
}

function resolveExportTarget(target: unknown): string | null {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const found = resolveExportTarget(item);
      if (found) return found;
    }
    return null;
  }
  if (target && typeof target === 'object') {
    const obj = target as Record<string, unknown>;
    const priority = ['types', 'import', 'require', 'node', 'default'];
    for (const key of priority) {
      if (key in obj) {
        const found = resolveExportTarget(obj[key]);
        if (found) return found;
      }
    }
    for (const val of Object.values(obj)) {
      const found = resolveExportTarget(val);
      if (found) return found;
    }
  }
  return null;
}

function mapTargetToDts(rawTarget: string, dtsFiles: Map<string, string>): string | null {
  let clean = rawTarget.replace(/\\/g, '/').trim();
  if (clean.startsWith('./')) clean = clean.slice(2);
  clean = posix.normalize(clean);

  if (dtsFiles.has(clean)) return clean;

  if (/\.(js|mjs|cjs)$/.test(clean)) {
    const base = clean.replace(/\.(js|mjs|cjs)$/, '');
    for (const ext of DTS_EXTENSIONS) {
      if (dtsFiles.has(`${base}${ext}`)) return `${base}${ext}`;
    }
  } else {
    for (const ext of DTS_EXTENSIONS) {
      if (dtsFiles.has(`${clean}${ext}`)) return `${clean}${ext}`;
      if (dtsFiles.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
    }
  }

  return null;
}

/**
 * Extracts the exported TypeScript public API surface (`.d.ts` + `package.json` `exports`)
 * from an npm `.tgz` archive strictly in memory.
 */
export function extractPublicApiSurface(tgzBytes: Uint8Array): PublicApiSurface {
  const extracted = extractTarGzFiles(
    tgzBytes,
    (relPath) => relPath === 'package.json' || isDtsFile(relPath),
  );

  const pkgJsonRaw = extracted.get('package.json');
  const pkgJson: PackumentVersion = pkgJsonRaw
    ? (JSON.parse(Buffer.from(pkgJsonRaw).toString('utf8')) as PackumentVersion)
    : {};

  const dtsFiles = new Map<string, string>();
  for (const [relPath, bytes] of extracted) {
    if (isDtsFile(relPath)) {
      dtsFiles.set(relPath, Buffer.from(bytes).toString('utf8'));
    }
  }

  const subpathToDts = new Map<string, string | null>();
  const wildcardExports: Array<{ prefix: string; suffix: string; rawTarget: string }> = [];
  let hasExportsField = false;

  if (pkgJson.exports !== undefined && pkgJson.exports !== null) {
    hasExportsField = true;
    const exp = pkgJson.exports;
    if (typeof exp === 'string' || Array.isArray(exp)) {
      const t = resolveExportTarget(exp);
      subpathToDts.set('.', t ? mapTargetToDts(t, dtsFiles) : null);
    } else if (typeof exp === 'object') {
      const obj = exp as Record<string, unknown>;
      const keys = Object.keys(obj);
      const isSubpathMap = keys.some((k) => k === '.' || k.startsWith('./'));
      if (isSubpathMap) {
        for (const [subpath, val] of Object.entries(obj)) {
          if (subpath === './package.json') continue;
          if (!subpath.startsWith('.')) continue;
          const t = resolveExportTarget(val);
          if (subpath.includes('*')) {
            const starIdx = subpath.indexOf('*');
            if (t) {
              wildcardExports.push({
                prefix: subpath.slice(0, starIdx),
                suffix: subpath.slice(starIdx + 1),
                rawTarget: t,
              });
            }
          } else {
            subpathToDts.set(subpath, t ? mapTargetToDts(t, dtsFiles) : null);
          }
        }
      } else {
        const t = resolveExportTarget(exp);
        subpathToDts.set('.', t ? mapTargetToDts(t, dtsFiles) : null);
      }
    }
  }

  // Fallback root entry resolution when `exports` does not specify `.`
  if (!subpathToDts.has('.')) {
    const candidates: string[] = [];
    if (pkgJson.types) candidates.push(pkgJson.types);
    if (pkgJson.typings) candidates.push(pkgJson.typings);
    if (pkgJson.main) candidates.push(pkgJson.main);
    candidates.push('index.d.ts', 'dist/index.d.ts');

    for (const c of candidates) {
      const mapped = mapTargetToDts(c, dtsFiles);
      if (mapped) {
        subpathToDts.set('.', mapped);
        break;
      }
    }
  }

  const parsedCache = new Map<string, Map<string, ExportedSymbol>>();

  function collectExportsFromFile(
    relPath: string,
    visiting: Set<string>,
  ): Map<string, ExportedSymbol> {
    const cached = parsedCache.get(relPath);
    if (cached) return cached;
    if (visiting.has(relPath)) return new Map();

    const text = dtsFiles.get(relPath);
    if (!text) return new Map();

    visiting.add(relPath);
    const sourceFile = ts.createSourceFile(
      relPath,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );

    const { locals, exported, defaultExport } = extractTopLevelDeclarations(
      sourceFile.statements,
      sourceFile,
    );
    const result = new Map<string, ExportedSymbol>(exported);
    if (defaultExport) {
      result.set('default', { ...defaultExport, name: 'default' });
    }

    for (const stmt of sourceFile.statements) {
      if (ts.isExportAssignment(stmt) && stmt.isExportEquals) {
        if (ts.isIdentifier(stmt.expression)) {
          const target = locals.get(stmt.expression.text);
          if (target) {
            result.set('default', { ...target, name: 'default' });
            if (target.namespaceMembers) {
              for (const [k, v] of target.namespaceMembers) {
                if (!result.has(k)) {
                  result.set(k, v);
                }
              }
            }
          }
        }
      } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
        if (ts.isIdentifier(stmt.expression)) {
          const target = locals.get(stmt.expression.text);
          if (target) {
            result.set('default', { ...target, name: 'default' });
          } else {
            result.set('default', {
              name: 'default',
              kind: 'variable',
              normalizedType: stmt.expression.text,
            });
          }
        } else {
          result.set('default', {
            name: 'default',
            kind: 'variable',
            normalizedType: printNode(stmt.expression, sourceFile),
          });
        }
      } else if (ts.isExportDeclaration(stmt)) {
        const modSpec =
          stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
            ? stmt.moduleSpecifier.text
            : null;
        const targetFile = modSpec
          ? resolveRelativeDts(relPath, modSpec, dtsFiles)
          : null;
        const targetExports = targetFile
          ? collectExportsFromFile(targetFile, visiting)
          : null;

        if (!stmt.exportClause && targetExports) {
          for (const [k, v] of targetExports) {
            if (k !== 'default' && !result.has(k)) {
              result.set(k, v);
            }
          }
        } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause) && targetExports) {
          result.set(stmt.exportClause.name.text, {
            name: stmt.exportClause.name.text,
            kind: 'namespace',
            namespaceMembers: new Map(targetExports),
          });
        } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            const localName = (el.propertyName ?? el.name).text;
            const exportName = el.name.text;
            const sym = targetExports
              ? targetExports.get(localName)
              : locals.get(localName);
            if (sym) {
              result.set(exportName, { ...sym, name: exportName });
            }
          }
        }
      }
    }

    visiting.delete(relPath);
    parsedCache.set(relPath, result);
    return result;
  }

  function resolveSubpathDts(subpath: string): string | null {
    if (subpathToDts.has(subpath)) {
      return subpathToDts.get(subpath) ?? null;
    }
    if (hasExportsField) {
      // Check wildcard `exports` patterns (e.g. "./*": "./dist/*.js")
      for (const wc of wildcardExports) {
        if (
          subpath.startsWith(wc.prefix) &&
          subpath.endsWith(wc.suffix) &&
          subpath.length >= wc.prefix.length + wc.suffix.length
        ) {
          const matched = subpath.slice(
            wc.prefix.length,
            subpath.length - wc.suffix.length,
          );
          const candidateTarget = wc.rawTarget.replace(/\*/g, matched);
          const mapped = mapTargetToDts(candidateTarget, dtsFiles);
          if (mapped) return mapped;
        }
      }
      // Explicit `exports` field controls allowed subpaths
      return null;
    }
    const clean = subpath.replace(/^\.\//, '');
    return mapTargetToDts(clean, dtsFiles) ?? mapTargetToDts(`dist/${clean}`, dtsFiles);
  }

  return {
    hasExportsField,
    dtsFileCount: dtsFiles.size,
    availableSubpaths: new Set(subpathToDts.keys()),
    getSubpathExports(subpath: string): Map<string, ExportedSymbol> | null {
      const entry = resolveSubpathDts(subpath);
      if (!entry) return null;
      return collectExportsFromFile(entry, new Set());
    },
  };
}
