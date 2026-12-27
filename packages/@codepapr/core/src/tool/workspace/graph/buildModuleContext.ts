import { buildCodeMask, isCodeIndex, jsModulePattern, maskNonCode } from './codeMask';
import { detectLanguage } from './graphLanguage';
import { collapseWhitespace, splitTopLevelList } from './graphUtils';
import { isRelativeImport, resolveJsImport, resolveRustImport } from './modulePaths';
import { buildCsharpModuleContext, buildPhpModuleContext, buildKotlinModuleContext, buildDartModuleContext } from './packageImports';
import { addImportedBinding, emptyModuleContext } from './moduleContext';
import type { FileModuleContext, ModuleBinding, ModuleReference, ModuleReexport, ProjectGraphSymbolCandidate } from './moduleContext';
import type { createJavaImportResolver } from './javaImports';
import type { createGoImportResolver } from './goImports';
import type { createFileImports } from './fileImports';
import type { PythonImportResolver } from './pythonImports';

function parseNamedBindings(raw: string): Array<{ localName: string; importedName: string }> {
  const normalized = raw.trim().replace(/^\{/, '').replace(/\}$/, '');
  if (!normalized) {
    return [];
  }

  return splitTopLevelList(normalized)
    .map((part) => part.replace(/^type\s+/i, '').trim())
    .filter(Boolean)
    .map((part) => {
      const [importedName, localName] = part.split(/\s+as\s+/i).map((item) => item.trim());
      return {
        importedName,
        localName: localName || importedName,
      };
    })
    .filter((binding) => Boolean(binding.localName) && Boolean(binding.importedName));
}

interface ModuleResolvers {
  files: ReturnType<typeof createFileImports>;
  python: PythonImportResolver;
  java: ReturnType<typeof createJavaImportResolver>;
  go: ReturnType<typeof createGoImportResolver<ProjectGraphSymbolCandidate>>;
}

export function buildModuleContext(
  sourcePath: string,
  content: string,
  allFiles: ReadonlySet<string>,
  resolvers: ModuleResolvers,
  language?: string,
): FileModuleContext {
  const normLang = detectLanguage(sourcePath, language);

  switch (normLang) {
    case 'python':
      return buildPythonModuleContext(sourcePath, content, resolvers.python);
    case 'rust':
      return buildRustModuleContext(sourcePath, content, allFiles);
    case 'go':
      return buildGoModuleContext(sourcePath, resolvers.go);
    case 'java':
      return resolvers.java(sourcePath, content);
    case 'csharp':
      return buildCsharpModuleContext(sourcePath, maskNonCode(content, 'csharp'), allFiles);
    case 'swift':
      return resolvers.files.swift(content);
    case 'cpp':
      return resolvers.files.cpp(sourcePath, content);
    case 'ruby':
      return resolvers.files.ruby(sourcePath, content);
    case 'php':
      return buildPhpModuleContext(sourcePath, maskNonCode(content, 'mixed'), allFiles);
    case 'kotlin':
      return buildKotlinModuleContext(sourcePath, maskNonCode(content, 'c-like'), allFiles);
    case 'dart':
      return buildDartModuleContext(sourcePath, content, allFiles);
    case 'typescript':
    case 'javascript':
      return buildJsTsModuleContext(sourcePath, content, allFiles);
    default:
      return emptyModuleContext();
  }
}

// JS and TS import statements must not consume unrelated declarations.
function buildJsTsModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const importedSymbols = new Map<string, ModuleBinding[]>();
  const importedNamespaces = new Map<string, ModuleBinding>();
  const reexports: ModuleReexport[] = [];
  let unresolvedLocalImports = 0;
  const code = buildCodeMask(content, 'javascript');
  // 相对/绝对路径导入必须解析到项目文件；解析失败说明图有缺口。
  // 裸包名（react、lodash 等）属于外部依赖，不计入。
  const isLocalSpecifier = (specifier: string): boolean =>
    isRelativeImport(specifier) || specifier.startsWith('/');
  const staticModulePattern = jsModulePattern();
  const sideEffectImportPattern = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  const dynamicModulePatterns: Array<{ pattern: RegExp; kind: ModuleReference['kind'] }> = [
    { pattern: /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, kind: 'imports' },
    { pattern: /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g, kind: 'imports' },
  ];

  let staticMatch = staticModulePattern.exec(content);
  while (staticMatch) {
    const keyword = staticMatch[1]?.trim();
    if (!isCodeIndex(code, staticMatch.index)) {
      staticMatch = staticModulePattern.exec(content);
      continue;
    }
    const clause = collapseWhitespace(staticMatch[2] ?? '');
    const specifier = staticMatch[3]?.trim() ?? '';
    const targetPath = resolveJsImport(sourcePath, specifier, allFiles);

    if (!targetPath && isLocalSpecifier(specifier)) {
      unresolvedLocalImports += 1;
    }

    if (targetPath) {
      const kind: ModuleReference['kind'] = keyword === 'export' ? 'reexports' : 'imports';
      references.push({ kind, specifier, targetPath });

      if (keyword === 'import') {
        const clauseParts = splitTopLevelList(clause.replace(/^type\s+/i, '').trim());
        for (const part of clauseParts) {
          if (!part) {
            continue;
          }

          if (/^\*\s+as\s+/i.test(part)) {
            const alias = part.replace(/^\*\s+as\s+/i, '').trim();
            if (alias) {
              importedNamespaces.set(alias, {
                targetPath,
                namespace: true,
              });
            }
            continue;
          }

          if (part.startsWith('{') && part.endsWith('}')) {
            for (const binding of parseNamedBindings(part)) {
              addImportedBinding(importedSymbols, binding.localName, {
                targetPath,
                importedName: binding.importedName,
              });
            }
            continue;
          }

          addImportedBinding(importedSymbols, part.trim(), {
            targetPath,
            importedName: 'default',
          });
        }
      } else if (keyword === 'export') {
        const clauseParts = splitTopLevelList(clause.replace(/^type\s+/i, '').trim());
        for (const part of clauseParts) {
          if (!part) {
            continue;
          }
          if (part === '*' || /^\*\s*$/.test(part)) {
            reexports.push({ targetPath, star: true });
            continue;
          }
          if (/^\*\s+as\s+/i.test(part)) {
            continue;
          }
          if (part.startsWith('{') && part.endsWith('}')) {
            for (const binding of parseNamedBindings(part)) {
              reexports.push({
                targetPath,
                importedName: binding.importedName,
                localName: binding.localName,
              });
            }
          }
        }
      }
    }

    staticMatch = staticModulePattern.exec(content);
  }

  let sideEffectMatch = sideEffectImportPattern.exec(content);
  while (sideEffectMatch) {
    const importOffset = sideEffectMatch[0].search(/\bimport\b/);
    if (!isCodeIndex(code, sideEffectMatch.index + Math.max(0, importOffset))) {
      sideEffectMatch = sideEffectImportPattern.exec(content);
      continue;
    }
    const specifier = sideEffectMatch[1]?.trim() ?? '';
    const targetPath = resolveJsImport(sourcePath, specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
    } else if (isLocalSpecifier(specifier)) {
      unresolvedLocalImports += 1;
    }
    sideEffectMatch = sideEffectImportPattern.exec(content);
  }

  for (const { pattern, kind } of dynamicModulePatterns) {
    let match = pattern.exec(content);
    while (match) {
      if (!isCodeIndex(code, match.index)) {
        match = pattern.exec(content);
        continue;
      }
      const specifier = match[1]?.trim() ?? '';
      const targetPath = resolveJsImport(sourcePath, specifier, allFiles);
      if (targetPath) {
        references.push({ kind, specifier, targetPath });
      } else if (isLocalSpecifier(specifier)) {
        unresolvedLocalImports += 1;
      }
      match = pattern.exec(content);
    }
  }

  return {
    references,
    importedSymbols,
    importedNamespaces,
    reexports,
    unresolvedLocalImports,
  };
}

function buildPythonModuleContext(sourcePath: string, content: string, python: PythonImportResolver): FileModuleContext {
  const references: ModuleReference[] = [];
  const importedSymbols = new Map<string, ModuleBinding[]>();
  const importedNamespaces = new Map<string, ModuleBinding>();
  let unresolvedLocalImports = 0;
  const code = buildCodeMask(content, 'python');

  const fromImportPattern = /^[\t ]*from[\t ]+(\.+[A-Za-z_][\w.]*|\.+|[A-Za-z_][\w.]*)[\t ]+import[\t ]+(.+)/gm;
  const bareImportPattern = /^[\t ]*import[\t ]+([A-Za-z_][\w.]*)(?:[\t ]+as[\t ]+(\w+))?/gm;

  let match: RegExpExecArray | null;
  match = fromImportPattern.exec(content);
  while (match) {
    if (!isCodeIndex(code, match.index)) {
      match = fromImportPattern.exec(content);
      continue;
    }
    const modulePath = match[1].trim();
    const importList = match[2].trim();
    const isRelative = modulePath.startsWith('.');
    const targetPath = python.resolve(sourcePath, modulePath);
    if (targetPath) references.push({ kind: 'imports', specifier: modulePath, targetPath });
    let resolved = Boolean(targetPath);
    for (const { importedName, localName } of parseNamedBindings(importList.split('#')[0])) {
      if (importedName === '*') continue;
      const specifier = modulePath + (modulePath.endsWith('.') ? '' : '.') + importedName;
      const submodule = python.child(sourcePath, targetPath, specifier, importedName);
      if (submodule) {
        references.push({ kind: 'imports', specifier, targetPath: submodule });
        importedNamespaces.set(localName, { targetPath: submodule, namespace: true });
        resolved = true;
        continue;
      }
      if (targetPath) addImportedBinding(importedSymbols, localName, { targetPath, importedName });
    }
    if (!resolved && isRelative) unresolvedLocalImports++;
    match = fromImportPattern.exec(content);
  }

  match = bareImportPattern.exec(content);
  while (match) {
    if (!isCodeIndex(code, match.index)) {
      match = bareImportPattern.exec(content);
      continue;
    }
    const modulePath = match[1].trim();
    const alias = match[2]?.trim();
    const targetPath = python.resolve(sourcePath, modulePath);
    if (targetPath) {
      references.push({ kind: 'imports', specifier: modulePath, targetPath });
      if (alias) {
        importedNamespaces.set(alias, { targetPath, namespace: true });
      } else {
        const topName = modulePath.split('.')[0];
        if (topName) {
          importedNamespaces.set(topName, { targetPath, namespace: true });
        }
      }
    }
    match = bareImportPattern.exec(content);
  }

  return { references, importedSymbols, importedNamespaces, unresolvedLocalImports };
}

function buildRustModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const importedSymbols = new Map<string, ModuleBinding[]>();
  const importedNamespaces = new Map<string, ModuleBinding>();
  let unresolvedLocalImports = 0;
  const reexports: ModuleReexport[] = [];
  const code = maskNonCode(content, 'rust');
  const declarations = /^[\t ]*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/gm;
  for (const match of code.matchAll(declarations)) {
    const specifier = match[1];
    const targetPath = resolveRustImport(sourcePath, 'self::' + specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
      importedNamespaces.set(specifier, { targetPath, namespace: true });
    } else {
      unresolvedLocalImports++;
    }
  }

  const uses = /^[\t ]*(pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/gm;
  for (const match of code.matchAll(uses)) {
    const specifier = match[2].trim();
    if (!/^(?:crate|super|self)::/.test(specifier)) continue;
    const exported = Boolean(match[1]);
    const grouped = specifier.match(/^(.+?)::(\{[\s\S]*\}|\*)$/);
    const path = specifier.split(/\s+as\s+/)[0];
    const module = !grouped && resolveRustImport(sourcePath, path, allFiles);
    const parent = grouped?.[1] ?? path.slice(0, path.lastIndexOf('::'));
    const targetPath = module || resolveRustImport(sourcePath, parent, allFiles);
    if (!targetPath) {
      unresolvedLocalImports++;
      continue;
    }
    references.push({ kind: exported ? 'reexports' : 'imports', specifier, targetPath });
    const clause = grouped?.[2] ?? specifier.split('::').pop()!;
    for (const { localName, importedName } of parseNamedBindings(clause)) {
      if (module) {
        importedNamespaces.set(localName, { targetPath, namespace: true });
      } else if (importedName === '*') {
        if (exported) reexports.push({ targetPath, star: true });
      } else {
        addImportedBinding(importedSymbols, localName, { targetPath, importedName });
        if (exported) reexports.push({ targetPath, importedName, localName });
      }
    }
  }
  return { references, importedSymbols, importedNamespaces, reexports, unresolvedLocalImports };
}

function buildGoModuleContext(sourcePath: string, { resolve }: ModuleResolvers['go']): FileModuleContext {
  const context = emptyModuleContext();
  for (const { specifier, alias, pkg } of resolve(sourcePath)) {
    context.references.push({ kind: 'imports', specifier, targetPath: pkg.paths });
    if (alias === '_' || alias === '.') continue;
    context.importedNamespaces.set(alias, { targetPath: pkg.paths[0], packageExports: pkg.exports });
  }
  return context;
}
