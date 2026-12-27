import { normalizeGraphPath as normalizePath } from './graphUtils';

export function dirname(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(0, index) : '';
}

export function basename(path: string): string {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf('/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

export function basenameWithoutExtension(path: string): string {
  const name = basename(path);
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(0, index) : name;
}

export function joinRelativePath(baseDir: string, specifier: string): string | null {
  const parts = [...baseDir.split('/'), ...specifier.split('/')].filter(Boolean);
  const normalized: string[] = [];

  for (const part of parts) {
    if (part === '.') {
      continue;
    }
    if (part === '..') {
      if (normalized.length === 0) {
        return null;
      }
      normalized.pop();
      continue;
    }
    normalized.push(part);
  }

  return normalized.join('/');
}

// Build only on the first unresolved import. Cache misses and ambiguities,
// too, so e.g. every Swift file importing Foundation pays for one lookup.
export function createSuffixLookup(
  files: ReadonlySet<string>,
  modulePath: (path: string) => string | undefined = (path) => path,
) {
  let candidates: Map<string, string[]> | undefined;
  const matches = new Map<string, string | null | undefined>();
  return (name: string): string | null | undefined => {
    if (matches.has(name)) return matches.get(name);
    if (!candidates) {
      candidates = new Map();
      for (const path of files) {
        const key = modulePath(path);
        if (!key) continue;
        const file = key.slice(key.lastIndexOf('/') + 1);
        const bucket = candidates.get(file);
        if (bucket) bucket.push(path);
        else candidates.set(file, [path]);
      }
    }
    let match: string | null | undefined;
    const suffix = '/' + name;
    for (const path of candidates.get(name.slice(name.lastIndexOf('/') + 1)) ?? []) {
      if (!modulePath(path)?.endsWith(suffix)) continue;
      if (match) {
        match = null;
        break;
      }
      match = path;
    }
    matches.set(name, match);
    return match;
  };
}
