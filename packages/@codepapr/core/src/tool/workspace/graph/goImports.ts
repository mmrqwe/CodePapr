import type { ProjectGraphFileContent, ProjectGraphSymbolInput } from '../../projectGraph';

interface GoImport {
  alias?: string;
  specifier: string;
}

// Stop at the first declaration. Import-like text in comments, literals and
// function bodies must not introduce package bindings.
function header(content: string) {
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|\x60[^\x60]*\x60|[\p{ID_Continue}]+|\S/gu;
  const next = () => {
    let match: RegExpExecArray | null;
    while ((match = tokens.exec(content))) {
      if (match[0] !== ';' && !match[0].startsWith('/')) return match[0];
    }
    return '';
  };
  if (next() !== 'package') return;
  const name = next();
  const imports: GoImport[] = [];
  while (next() === 'import') {
    let token = next();
    const grouped = token === '(';
    if (grouped) token = next();
    while (token && token !== ')') {
      const alias = /^["\x60]/.test(token) ? undefined : token;
      const literal = alias ? next() : token;
      if (!/^["\x60]/.test(literal)) break;
      imports.push({ alias, specifier: literal.slice(1, -1) });
      if (!grouped) break;
      token = next();
    }
  }
  return { name, imports };
}

interface GoPackage<T> {
  name: string;
  paths: string[];
  exports: Map<string, T | null>;
}

function directory(path: string) {
  return path.slice(0, path.lastIndexOf('/') + 1);
}

export function createGoImportResolver<T extends { symbol: ProjectGraphSymbolInput }>(
  files: ReadonlySet<string>,
  sources: ReadonlyMap<string, ProjectGraphFileContent>,
  symbols: ReadonlyMap<string, T[]>,
) {
  const modules = new Map<string, { root: string; name?: string }>();
  const headers = new Map<string, NonNullable<ReturnType<typeof header>>>();
  const packages = new Map<string, GoPackage<T>>();
  let indexed = false;

  function moduleAt(dir: string) {
    const known = modules.get(dir);
    if (known) return known;
    let root = dir;
    while (root && !files.has(root + 'go.mod')) root = directory(root.slice(0, -1));
    const content = sources.get(root + 'go.mod')?.content;
    const name = content?.match(/^\s*module\s+"?([^\s"]+)"?/m)?.[1];
    const mod = { root, name };
    modules.set(dir, mod);
    return mod;
  }

  function index() {
    for (const [path, source] of sources) {
      if (!path.endsWith('.go')) continue;
      const file = header(source.content);
      if (!file) continue;
      headers.set(path, file);
      if (path.endsWith('_test.go') || /(?:^|\/)[_.][^/]*$/.test(path)) continue;
      const dir = directory(path);
      const pkg = packages.get(dir) ?? { name: file.name, paths: [] as string[], exports: new Map<string, T | null>() };
      if (pkg.name !== file.name) pkg.name = '';
      pkg.paths.push(path);
      for (const candidate of symbols.get(path) ?? []) {
        const { name, exported, containerName, kind } = candidate.symbol;
        if (!exported || !/^\p{Lu}/u.test(name) || containerName || kind === 'method') continue;
        // Build constraints may select one of several definitions. Without
        // the target's build tags the graph can only assert the dependency.
        pkg.exports.set(name, pkg.exports.has(name) ? null : candidate);
      }
      packages.set(dir, pkg);
    }
    indexed = true;
  }

  function resolve(path: string) {
    if (!indexed) index();
    const own = moduleAt(directory(path));
    const result: Array<{ specifier: string; alias: string; pkg: GoPackage<T> }> = [];
    if (!own.name) return result;
    for (const { alias, specifier } of headers.get(path)?.imports ?? []) {
      if (specifier !== own.name && !specifier.startsWith(own.name + '/')) continue;
      const target = own.root + (specifier === own.name ? '' : specifier.slice(own.name.length + 1) + '/');
      const pkg = packages.get(target);
      if (!pkg?.name || pkg.name === 'main' || moduleAt(target).root !== own.root) continue;
      result.push({ specifier, alias: alias ?? pkg.name, pkg });
    }
    return result;
  }

  return {
    resolve,
    packageName(path: string) {
      if (!indexed) index();
      return headers.get(path)?.name;
    },
  };
}
