import { resolveCsharpImport, resolvePhpUse, resolveKotlinImport, resolveDartImport } from './modulePaths';
import { buildCodeMask, isCodeIndex } from './codeMask';
import type { FileModuleContext, ModuleReference, ModuleBinding } from './moduleContext';

export function buildCsharpModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const importedSymbols = new Map<string, ModuleBinding[]>();
  const importedNamespaces = new Map<string, ModuleBinding>();

  const usingPattern = /^[\t ]*(?:global\s+)?using\s+(?:static\s+|([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_][\w.]*)(?:\s*;)/gm;

  let match: RegExpExecArray | null;
  match = usingPattern.exec(content);
  while (match) {
    const alias = match[1]?.trim();
    const specifier = match[2].trim();
    const targetPath = resolveCsharpImport(sourcePath, specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
    }
    const nsName = alias ?? specifier.split('.').pop() ?? specifier;
    importedNamespaces.set(nsName, { targetPath: targetPath ?? specifier, namespace: true });
    match = usingPattern.exec(content);
  }

  return { references, importedSymbols, importedNamespaces };
}

export function buildPhpModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const usePattern = /(?:^|\n)\s*use\s+([^\s;{(]+)/g;
  let match = usePattern.exec(content);
  while (match) {
    const specifier = match[1]?.trim() ?? '';
    const targetPath = specifier && resolvePhpUse(specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
    }
    match = usePattern.exec(content);
  }
  return { references, importedSymbols: new Map(), importedNamespaces: new Map() };
}

export function buildKotlinModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const importPattern = /(?:^|\n)\s*import\s+([^\s;]+)/g;
  let match = importPattern.exec(content);
  while (match) {
    const specifier = match[1]?.trim() ?? '';
    const targetPath = specifier && resolveKotlinImport(specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
    }
    match = importPattern.exec(content);
  }
  return { references, importedSymbols: new Map(), importedNamespaces: new Map() };
}

export function buildDartModuleContext(sourcePath: string, content: string, allFiles: ReadonlySet<string>): FileModuleContext {
  const references: ModuleReference[] = [];
  const code = buildCodeMask(content, 'c-like');
  const importPattern = /^[\t ]*import\s+['"]([^'"]+)['"]/gm;
  let match = importPattern.exec(content);
  while (match) {
    const specifier = match[1]?.trim() ?? '';
    const targetPath = isCodeIndex(code, match.index + match[0].indexOf('import')) && specifier && resolveDartImport(sourcePath, specifier, allFiles);
    if (targetPath) {
      references.push({ kind: 'imports', specifier, targetPath });
    }
    match = importPattern.exec(content);
  }
  return { references, importedSymbols: new Map(), importedNamespaces: new Map() };
}
