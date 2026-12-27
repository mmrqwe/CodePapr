import { maskGraphNonCode } from '@codepapr/core';
import type { WorkspaceMapSymbolSummary } from './workspaceToolUtils';

export type ProjectMapStubFamily = keyof typeof STUB_PATTERNS | 'html' | 'css' | 'json' | 'yaml';

const languages = new Map<string, { family: ProjectMapStubFamily; label: string }>();
function register(family: ProjectMapStubFamily, label: string, extensions: string = family) {
  for (const extension of extensions.split(' ')) languages.set(extension, { family, label });
}

register('ts', 'TypeScript', 'ts mts cts');
register('ts', 'TSX', 'tsx');
register('js', 'JavaScript', 'js cjs mjs');
register('js', 'JSX', 'jsx');
register('cpp', 'C / C++', 'c cc cpp cxx h hh hpp hxx');
register('py', 'Python');
register('cs', 'C#');
register('rs', 'Rust');
register('go', 'Go');
register('java', 'Java');
register('swift', 'Swift');
register('rb', 'Ruby');
register('php', 'PHP');
register('kt', 'Kotlin', 'kt kts');
register('dart', 'Dart');
register('html', 'HTML', 'html htm');
register('css', 'CSS', 'css scss less');
register('json', 'JSON', 'json jsonc');
register('yaml', 'YAML', 'yaml yml');

function languageFor(path: string) {
  const dot = path.lastIndexOf('.');
  return dot < 0 ? undefined : languages.get(path.slice(dot + 1).toLowerCase());
}

export function detectProjectMapLanguage(path: string): string | undefined {
  return languageFor(path)?.label;
}

export function stubPatternFamily(path: string): ProjectMapStubFamily | undefined {
  return languageFor(path)?.family;
}

const STUB_PATTERNS = {
  ts: [
    /^(export\s+)?(default\s+)?(async\s+)?function\s+\w+/,
    /^(export\s+)?class\s+\w+/,
    /^(export\s+)?interface\s+\w+/,
    /^(export\s+)?type\s+\w+/,
    /^(export\s+)?const\s+\w+\s*=/,
  ],
  js: [
    /^(export\s+)?(default\s+)?(async\s+)?function\s+\w+/,
    /^(export\s+)?class\s+\w+/,
    /^(export\s+)?const\s+\w+\s*=/,
  ],
  rs: [/^(pub\s+)?(struct|enum|trait)\s+\w+/, /^(pub\s+)?(async\s+)?fn\s+\w+/],
  py: [/^(async\s+def|def|class)\s+\w+/],
  cs: [
    /^(public|internal|private|protected|sealed|abstract|partial|static|\s)*(class|record|interface|enum)\s+\w+/i,
    /^(public|internal|private|protected|static|sealed|abstract|virtual|override|async|partial|\s)+[\w<>[\],?.]+\s+\w+\s*\([^)]*\)/i,
  ],
  cpp: [
    /^(template\s*<[^>]+>\s*)?(class|struct|enum|namespace)\s+\w+/i,
    /^(?:inline\s+|static\s+|constexpr\s+|virtual\s+|explicit\s+|friend\s+|extern\s+|mutable\s+|consteval\s+|constinit\s+)*[\w:<>~*&\s]+\s+\w+\s*\([^;{}]*\)\s*(?:const)?\s*(?:noexcept)?\s*(?:override|final)?\s*(?:\{|;)?/i,
  ],
  go: [/^(func|type)\s+\w+/],
  java: [
    /^(public|private|protected|static|final|abstract|sealed|non-sealed|\s)*(class|record|interface|enum)\s+\w+/i,
    /^(public|private|protected|static|final|abstract|synchronized|native|\s)+[\w<>[\],?.]+\s+\w+\s*\([^)]*\)/i,
  ],
  swift: [
    /^(?:@\w+(?:\([^)]*\))?\s*)*(?:public|internal|private|fileprivate|open|final|indirect|\s)*(class|struct|enum|protocol|actor)\s+\w+/i,
    /^(?:@\w+(?:\([^)]*\))?\s*)*(?:public|internal|private|fileprivate|open|final|static|class|mutating|nonmutating|override|convenience|required|async|throws|rethrows|\s)*func\s+\w+\s*\(/i,
    /^(?:@\w+(?:\([^)]*\))?\s*)*(?:public|internal|private|fileprivate|open|static|lazy|\s)*(?:let|var)\s+\w+/i,
  ],
  rb: [
    /^\s*(class|module)\s+[A-Z]/,
    /^\s*def\s+(self\.)?\w+/,
    /^\s*(attr_accessor|attr_reader|attr_writer)\s+/,
  ],
  php: [
    /^\s*(abstract\s+|final\s+)?(class|interface|trait|enum)\s+\w+/i,
    /^\s*(public\s+|private\s+|protected\s+|static\s+|abstract\s+|final\s+)*function\s+\w+\s*\(/i,
    /^\s*(use|namespace)\s+\S+/,
  ],
  kt: [
    /^\s*(public\s+|private\s+|internal\s+|protected\s+|open\s+|abstract\s+|data\s+|sealed\s+|inner\s+)*(class|object|interface|enum)\s+\w+/i,
    /^\s*(public\s+|private\s+|internal\s+|protected\s+|override\s+|open\s+|suspend\s+|tailrec\s+|inline\s+)*fun\s+\w+\s*\(/i,
    /^\s*(val|var)\s+\w+/,
  ],
  dart: [
    /^\s*(abstract\s+|sealed\s+|base\s+|final\s+|mixin\s+)*(class|enum|mixin|extension)\s+\w+/i,
    /^\s*(static\s+|async\s+)?\w+\s+(\w+)\s*\(/,
    /^\s*(final\s+|const\s+|late\s+|static\s+)*(var|int|String|bool|double|num|dynamic)\s+\w+/,
  ],
};

export const TYPESCRIPT_AST_FAMILIES = new Set<ProjectMapStubFamily>(['ts', 'js']);
export const STRUCTURAL_AST_FAMILIES = new Set<ProjectMapStubFamily>(['py', 'rs', 'go', 'java', 'cs', 'cpp', 'swift', 'ts', 'js']);

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateLine(value: string, maxLength: number = 160): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function normalizeStubLine(line: string): string {
  return truncateLine(
    collapseWhitespace(line)
      .replace(/\s*\{$/, ' {')
      .replace(/\s*=>\s*\{$/, ' => {')
  );
}

function fallbackSymbolName(stub: string): string {
  const matchers = [
    /\b(?:class|record|interface|enum|struct|trait|type|protocol|actor)\s+([A-Za-z_][\w$]*)/,
    /\b(?:fn|function|def|func|fun)\s+([A-Za-z_][\w$]*)/,
    /\b(?:const|let|var)\s+([A-Za-z_][\w$]*)/,
    /([A-Za-z_][\w$]*)\s*\([^)]*\)/,
  ];
  for (const matcher of matchers) {
    const match = stub.match(matcher);
    if (match?.[1]) return match[1];
  }
  return stub;
}

function fallbackSymbolKind(stub: string): string {
  if (/\bprotocol\b/i.test(stub)) return 'interface';
  if (/\binterface\b/i.test(stub)) return 'interface';
  if (/\btype\b/i.test(stub)) return 'type';
  if (/\benum\b/i.test(stub)) return 'enum';
  if (/\b(?:class|record|struct|actor)\b/i.test(stub)) return 'class';
  if (/\btrait\b/i.test(stub)) return 'trait';
  if (/\b(?:fn|function|def|func|fun)\b/i.test(stub)) return 'function';
  if (/\b(?:const|let|var)\b/i.test(stub)) return 'variable';
  return 'symbol';
}

// Configuration values, markup attributes and inline styles do not belong
// in user-facing symbol outlines or the context sent to a model.
const selectors = {
  json: /^[\s{,]*"([\p{ID_Start}_$][\p{ID_Continue}$.-]*)"\s*:/u,
  yaml: /^\s*(?:-\s+)?([\p{ID_Start}_$][\p{ID_Continue}$.-]*)\s*:/u,
  html: /^\s*<([A-Za-z][\w-]*)\b/,
  css: /^\s*([.#][\w-]+|@(?:media|keyframes|supports|container)\b)/,
};

export function hasSelectorOutline(family: ProjectMapStubFamily): family is keyof typeof selectors {
  return Object.prototype.hasOwnProperty.call(selectors, family);
}

export function extractPatternSymbols(path: string, content: string, maxSymbols: number): WorkspaceMapSymbolSummary[] {
  const family = stubPatternFamily(path);
  if (!family || maxSymbols <= 0) return [];
  const stubs: WorkspaceMapSymbolSummary[] = [];
  const seen = new Set<string>();
  const selector = hasSelectorOutline(family);
  const lines = (selector ? content : maskGraphNonCode(path, content)).split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (selector) {
      const name = trimmed.match(selectors[family])?.[1];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const kind = family === 'html' ? 'element' : family === 'css' ? 'selector' : 'property';
      stubs.push({ name, kind, signature: name, line: index + 1, exported: false });
    } else {
      if (!STUB_PATTERNS[family].some(pattern => pattern.test(trimmed))) continue;
      const signature = normalizeStubLine(trimmed);
      if (!signature || seen.has(signature)) continue;
      seen.add(signature);
      stubs.push({
        name: fallbackSymbolName(signature), kind: fallbackSymbolKind(signature),
        signature, line: index + 1, exported: /^export\b/.test(trimmed),
      });
    }
    if (stubs.length >= maxSymbols) break;
  }
  return stubs;
}
