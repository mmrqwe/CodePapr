import type { FileModuleContext, ModuleBinding, ProjectGraphSymbolCandidate as Candidate } from './moduleContext';
import { isCallableSymbolKind } from './graphSymbols';
import { languageFromPath } from './graphLanguage';

type Match = Candidate | null;
type NameIndex = Map<string, Match>;

function record(index: NameIndex, name: string, candidate: Candidate) {
  if (!index.has(name)) index.set(name, candidate);
  else if (index.get(name)?.id !== candidate.id) index.set(name, null);
}

/** Index only the files actually queried during one graph build. A null
 * entry means an ambiguous symbol and must not trigger a wider search. */
export class SymbolResolver {
  private readonly exports = new Map<string, NameIndex>();
  private readonly calls = new Map<string, NameIndex>();
  private readonly bases: NameIndex = new Map();
  private readonly resolved = new Map<string, Match>();

  constructor(
    private readonly byPath: ReadonlyMap<string, Candidate[]>,
    private readonly modules: ReadonlyMap<string, FileModuleContext>,
  ) {}

  localCall(path: string, name: string): Match | undefined {
    let names = this.calls.get(path);
    if (!names) {
      names = new Map();
      for (const item of this.byPath.get(path) ?? []) {
        if (isCallableSymbolKind(item.symbol.kind)) record(names, item.qualifiedName, item);
      }
      this.calls.set(path, names);
    }
    return names.get(name);
  }

  registerBase(child: Candidate, base: Candidate) {
    record(this.bases, child.path + '\0' + child.qualifiedName, base);
  }

  memberCall(path: string, owner: string, name: string, skipLocal: boolean): Match | undefined {
    if (!skipLocal) {
      const direct = this.localCall(path, owner + '.' + name);
      if (direct !== undefined) return direct;
    }
    // Only walk resolved extends links. Don't guess between multiple bases,
    // overloads, or a cycle in a partially edited hierarchy.
    const visited = new Set<string>();
    let key = path + '\0' + owner;
    while (!visited.has(key)) {
      visited.add(key);
      const base = this.bases.get(key);
      if (!base) return base;
      key = base.path + '\0' + base.qualifiedName;
      if (visited.has(key)) break;
      const method = this.localCall(base.path, base.symbol.name + '.' + name);
      if (method !== undefined) return method;
    }
    return null;
  }

  binding(bindings: readonly ModuleBinding[], name: string): Match {
    let match: Match = null;
    for (const binding of bindings) {
      const resolved = this.exported(binding.targetPath, binding.importedName ?? name);
      if (resolved && match && match.id !== resolved.id) return null;
      if (resolved) match = resolved;
    }
    return match;
  }

  private exportedNames(path: string): NameIndex {
    const cached = this.exports.get(path);
    if (cached) return cached;
    const top = new Map<string, Match>();
    const members = new Map<string, Match>();
    const isJava = languageFromPath(path) === 'java';
    for (const item of this.byPath.get(path) ?? []) {
      const { symbol } = item;
      if (/(^|\s)default(\s|$)/.test(symbol.signature)) record(top, 'default', item);
      if (!symbol.exported) continue;
      if (!symbol.containerName) record(top, symbol.name, item);
      else {
        record(members, item.qualifiedName, item);
        if (isJava && /\bstatic\b/.test(symbol.signature)) record(members, symbol.name, item);
      }
    }
    // Keep the single-export fallback for providers that omit the JS export
    // statement, but never use it ahead of an explicit default re-export.
    if (top.size === 1 && !top.has('default') && !this.modules.get(path)?.reexports?.some(e => e.localName === 'default')) {
      top.set('default', top.values().next().value ?? null);
    }
    for (const [name, item] of members) if (!top.has(name)) top.set(name, item);
    this.exports.set(path, top);
    return top;
  }

  exported(path: string, name: string): Match {
    const key = path + '\0' + name;
    if (this.resolved.has(key)) return this.resolved.get(key)!;
    const target = this.follow(path, name);
    this.resolved.set(key, target);
    return target;
  }

  private follow(path: string, name: string): Match {
    // Traverse iteratively. Cycles and diamonds visit each (file, name) once,
    // and an ambiguous nested star cannot be hidden by another export path.
    const queue = [{ path, name }];
    const seen = new Set<string>();
    let found: Match = null;
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i];
      const key = current.path + '\0' + current.name;
      if (seen.has(key)) continue;
      seen.add(key);
      const direct = this.exportedNames(current.path).get(current.name);
      if (direct !== undefined) {
        if (!direct || (found && direct.id !== found.id)) return null;
        found = direct;
        continue;
      }
      const reexports = this.modules.get(current.path)?.reexports ?? [];
      const named = reexports.find(item => item.localName === current.name);
      if (named) {
        queue.push({ path: named.targetPath, name: named.importedName ?? current.name });
      } else if (current.name !== 'default') {
        for (const item of reexports) {
          if (item.star) queue.push({ path: item.targetPath, name: current.name });
        }
      }
    }
    return found;
  }
}
