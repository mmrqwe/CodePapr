import { createSuffixLookup, dirname as directory } from './importPaths';

const PACKAGE_FILE = '__init__.py';

function join(dir: string, name: string): string {
  return dir ? dir + '/' + name : name;
}

// A missing module (undefined) may be a namespace package. An ambiguous one
// (null) must not acquire children from an arbitrary matching package.
type Match = string | undefined | null;

export function createPythonImportResolver(files: ReadonlySet<string>) {
  const bySuffix = createSuffixLookup(files, (path) => {
    if (!path.endsWith('.py')) return undefined;
    return path.endsWith('/' + PACKAGE_FILE) ? directory(path) : path.slice(0, -3);
  });

  function exact(base: string): string | undefined {
    if (files.has(base + '.py')) return base + '.py';
    const init = join(base, PACKAGE_FILE);
    if (files.has(init)) return init;
    return undefined;
  }

  function resolve(sourcePath: string, specifier: string): Match {
    const dots = specifier.match(/^\.+/)?.[0].length ?? 0;
    const name = specifier.slice(dots).replace(/\./g, '/');
    let dir = directory(sourcePath);
    if (!dots) return (dir && exact(join(dir, name))) || exact(name) || bySuffix(name);
    for (let i = 1; i < dots; i++) {
      if (!dir) return undefined;
      dir = directory(dir);
    }
    if (name) return exact(join(dir, name));
    const init = join(dir, PACKAGE_FILE);
    return files.has(init) ? init : undefined;
  }

  function child(sourcePath: string, parent: Match, specifier: string, name: string): Match {
    if (parent === undefined) return resolve(sourcePath, specifier);
    if (parent === PACKAGE_FILE || parent?.endsWith('/' + PACKAGE_FILE)) {
      return exact(join(directory(parent), name));
    }
    return undefined;
  }

  return { resolve, child };
}

export type PythonImportResolver = ReturnType<typeof createPythonImportResolver>;
