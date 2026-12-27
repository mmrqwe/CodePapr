import { normalizeGraphPath as normalizePath } from './graphUtils';
import { dirname, basename, joinRelativePath } from './importPaths';

const EXTENSION_CANDIDATES = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
];

const INDEX_EXTENSION_CANDIDATES = [
  'index.ts',
  'index.tsx',
  'index.mts',
  'index.cts',
  'index.js',
  'index.jsx',
  'index.mjs',
  'index.cjs',
  'index.json',
];

const CSHARP_EXTENSION_CANDIDATES = ['', '.cs'];

export function isRelativeImport(specifier: string): boolean {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

export function resolveJsImport(sourcePath: string, specifier: string, allFiles: ReadonlySet<string>): string | null {
  if (!isRelativeImport(specifier)) return null;
  const base = joinRelativePath(dirname(sourcePath), specifier);
  if (base === null) {
    return null;
  }

  for (const extension of base ? EXTENSION_CANDIDATES : []) {
    const candidate = normalizePath(`${base}${extension}`);
    if (allFiles.has(candidate)) {
      return candidate;
    }
  }

  // Node-style ESM specifiers can refer to files that only exist after tsc.
  const js = base.match(/\.(mjs|cjs|jsx?)$/);
  if (js) {
    const alternatives = js[1] === 'mjs' ? ['.mts'] : js[1] === 'cjs' ? ['.cts'] : ['.ts', '.tsx'];
    for (const extension of alternatives) {
      const candidate = base.slice(0, -js[0].length) + extension;
      if (allFiles.has(candidate)) return candidate;
    }
  }

  for (const indexFile of INDEX_EXTENSION_CANDIDATES) {
    const candidate = base ? base + '/' + indexFile : indexFile;
    if (allFiles.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function resolveRustImport(sourcePath: string, specifier: string, allFiles: ReadonlySet<string>): string | null {
  const parts = specifier.split('::');
  const dir = dirname(sourcePath);
  const src = dir.split('/').lastIndexOf('src');
  const root = src >= 0 ? dir.split('/').slice(0, src + 1).join('/') : '';
  let base = /^(lib|main|mod)\.rs$/.test(basename(sourcePath)) ? dir : sourcePath.replace(/\.rs$/, '');
  if (parts[0] === 'crate') {
    base = root;
    parts.shift();
  } else if (parts[0] === 'self') {
    parts.shift();
  } else if (parts[0] === 'super') {
    while (parts[0] === 'super') {
      if (base === root) return null;
      base = dirname(base);
      parts.shift();
    }
  } else {
    return null;
  }
  const modulePath = [base, ...parts].filter(Boolean).join('/');
  const candidates = modulePath === root ? ['lib.rs', 'main.rs'].map(file => root ? root + '/' + file : file)
    : [modulePath + '.rs', modulePath + '/mod.rs'];
  return candidates.find(path => allFiles.has(path)) ?? null;
}

export function resolveCsharpImport(_sourcePath: string, specifier: string, allFiles: ReadonlySet<string>): string | null {
  const parts = specifier.split('.');
  for (let depth = parts.length; depth >= 1; depth--) {
    const basePath = parts.slice(0, depth).join('/');
    for (const ext of CSHARP_EXTENSION_CANDIDATES) {
      const candidate = normalizePath(`${basePath}${ext}`);
      if (allFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

export function resolvePhpUse(specifier: string, allFiles: ReadonlySet<string>): string | null {
  const pathParts = specifier.replace(/\\/g, '/').split('/');
  for (let depth = pathParts.length; depth >= 1; depth--) {
    const basePath = pathParts.slice(0, depth).join('/');
    for (const ext of ['', '.php']) {
      const candidate = normalizePath(`${basePath}${ext}`);
      if (allFiles.has(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveKotlinImport(specifier: string, allFiles: ReadonlySet<string>): string | null {
  const pathFromPackage = specifier.replace(/\./g, '/');
  for (const ext of ['', '.kt', '.kts']) {
    const candidate = normalizePath(`${pathFromPackage}${ext}`);
    if (allFiles.has(candidate)) return candidate;
  }
  for (const ext of ['', '.kt', '.kts']) {
    const candidate = normalizePath(`src/main/kotlin/${pathFromPackage}${ext}`);
    if (allFiles.has(candidate)) return candidate;
  }
  return null;
}

export function resolveDartImport(sourcePath: string, specifier: string, allFiles: ReadonlySet<string>): string | null {
  if (specifier.startsWith('package:')) return null;
  const sourceDir = dirname(sourcePath);
  const base = joinRelativePath(sourceDir, specifier);
  if (base) {
    for (const ext of ['', '.dart']) {
      const candidate = normalizePath(`${base}${ext}`);
      if (allFiles.has(candidate)) return candidate;
    }
  }
  for (const ext of ['', '.dart']) {
    const candidate = normalizePath(`lib/${specifier}${ext}`);
    if (allFiles.has(candidate)) return candidate;
  }
  return null;
}
