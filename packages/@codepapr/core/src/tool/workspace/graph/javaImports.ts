import { maskNonCode } from './codeMask';
import type { ProjectGraphFileContent } from './graphTypes';
import { basenameWithoutExtension, dirname } from './importPaths';
import { addImportedBinding, emptyModuleContext, type ProjectGraphSymbolCandidate } from './moduleContext';

/** Index a package once. A wildcard includes its direct members only, and
 * ambiguous classes from different modules must not be picked by file order. */
export function createJavaImportResolver(
  files: ReadonlySet<string>,
  contents: ReadonlyMap<string, ProjectGraphFileContent>,
  symbols: ReadonlyMap<string, ProjectGraphSymbolCandidate[]>,
) {
  const packages = new Map<string, Map<string, string | null>>();
  let indexed = false;

  function index() {
    for (const path of files) {
      if (!path.endsWith('.java') || /(?:package|module)-info\.java$/.test(path)) continue;
      const source = contents.get(path)?.content;
      const declared = source && maskNonCode(source, 'c-like').match(/^\s*package\s+([\p{ID_Continue}$.]+)\s*;/mu)?.[1];
      const packageName = declared || dirname(path)
        .replace(/^(?:.*\/)?src\/(?:(?:main|test)\/java\/)?/, '').replace(/\//g, '.');
      const members = packages.get(packageName) ?? new Map<string, string | null>();
      const name = basenameWithoutExtension(path);
      members.set(name, members.has(name) ? null : path);
      packages.set(packageName, members);
    }
    indexed = true;
  }

  return (sourcePath: string, content: string) => {
    const ctx = emptyModuleContext();
    const imports = /\bimport\s+(static\s+)?([\p{ID_Continue}$.]+(?:\.\*)?)\s*;/gu;
    const code = maskNonCode(content, 'c-like');
    const named = new Set<string>();
    for (const [, isStatic, specifier] of code.matchAll(imports)) {
      if (!indexed) index();
      const parts = specifier.split('.');
      const name = parts.pop()!;
      const className = isStatic ? parts.pop() : name;
      const members = packages.get(parts.join('.'));
      if (!members || !className) continue;
      if (className === '*') {
        const targets: string[] = [];
        for (const [member, path] of members) {
          if (!path || path === sourcePath) continue;
          targets.push(path);
          if (!named.has(member)) {
            addImportedBinding(ctx.importedSymbols, member, { targetPath: path, importedName: member, wildcard: true });
          }
        }
        if (targets.length) ctx.references.push({ kind: 'imports', specifier, targetPath: targets });
        continue;
      }
      const targetPath = members.get(className);
      if (!targetPath || targetPath === sourcePath) continue;
      ctx.references.push({ kind: 'imports', specifier, targetPath });
      if (name === '*') {
        for (const { symbol } of symbols.get(targetPath) ?? []) {
          if (!symbol.exported || !/\bstatic\b/.test(symbol.signature) || named.has(symbol.name)) continue;
          addImportedBinding(ctx.importedSymbols, symbol.name, { targetPath, importedName: symbol.name, wildcard: true });
        }
      } else {
        if (!named.has(name)) ctx.importedSymbols.delete(name);
        named.add(name);
        addImportedBinding(ctx.importedSymbols, name, { targetPath, importedName: name });
      }
    }
    return ctx;
  };
}
