import { buildCodeMask, isCodeIndex } from './codeMask';
import { normalizeGraphPath } from './graphUtils';
import { createSuffixLookup, dirname, joinRelativePath } from './importPaths';
import { emptyModuleContext } from './moduleContext';

// No compiler search paths / Ruby load path are available here. Prefer an
// explicit file and only trust a partial workspace path if it is unique.
export function createFileImports(files: ReadonlySet<string>) {
  const suffix = createSuffixLookup(files);
  const exact = (path: string | null) => path && files.has(path) ? path : undefined;

  function cpp(path: string, content: string) {
    const context = emptyModuleContext();
    const dir = dirname(path);
    const mask = content.includes('/*') || content.includes('R"') ? buildCodeMask(content, 'cpp') : undefined;
    const include = /^[\t ]*#[\t ]*include[\t ]*("[^"\r\n]+"|<[^>\r\n]+>)/gm;
    for (const match of content.matchAll(include)) {
      if (mask && !isCodeIndex(mask, match.index)) continue;
      const specifier = match[1];
      const raw = specifier.slice(1, -1);
      const name = normalizeGraphPath(raw);
      const local = specifier[0] === '"' ? exact(joinRelativePath(dir, name)) : undefined;
      const relative = /^\.\.?[\\/]/.test(raw);
      const targetPath = local ?? (relative ? undefined : exact(name) ?? suffix(name));
      if (targetPath) context.references.push({ kind: 'imports', specifier, targetPath });
    }

    for (const match of content.matchAll(/^[\t ]*using\s+namespace\s+([\w:]+)\s*;/gm)) {
      if (mask && !isCodeIndex(mask, match.index)) continue;
      const name = match[1].split('::').pop() ?? match[1];
      context.importedNamespaces.set(name, { targetPath: name, namespace: true });
    }
    return context;
  }

  function swift(content: string) {
    const context = emptyModuleContext();
    const mask = content.includes('/*') || content.includes('"""') ? buildCodeMask(content, 'swift') : undefined;
    const imports = /^[\t ]*(?:@testable\s+)?import\s+(?:(?:class|struct|enum|protocol|typealias|func|var|let)\s+)?(\w+(?:\.\w+)*)/gm;
    for (const match of content.matchAll(imports)) {
      if (mask && !isCodeIndex(mask, match.index)) continue;
      const specifier = match[1];
      const name = specifier.split('.')[0];
      const targetPath = exact(`Sources/${name}/${name}.swift`)
        ?? exact(name + '.swift')
        ?? exact(name.toLowerCase() + '.swift')
        ?? suffix(name + '.swift');
      if (targetPath) context.references.push({ kind: 'imports', specifier, targetPath });
      context.importedNamespaces.set(name, { targetPath: targetPath ?? name, namespace: true });
    }
    return context;
  }

  function ruby(path: string, content: string) {
    const context = emptyModuleContext();
    const dir = dirname(path);
    const mask = buildCodeMask(content, 'ruby');
    const requires = /^[\t ]*require(_relative)?(?:[\t ]*\([\t ]*|[\t ]+)(['"])([^'"\r\n]+)\2/gm;
    for (const match of content.matchAll(requires)) {
      if (!isCodeIndex(mask, match.index)) continue;
      const specifier = match[3];
      const name = specifier.endsWith('.rb') ? specifier : specifier + '.rb';
      const targetPath = match[1] ? exact(joinRelativePath(dir, name)) : exact(name) ?? suffix(name);
      if (targetPath) context.references.push({ kind: 'imports', specifier, targetPath });
    }
    return context;
  }

  return { cpp, swift, ruby };
}
