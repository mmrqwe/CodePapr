import {
  buildWorkspaceProjectGraph as buildCoreWorkspaceProjectGraph,
  extractStructuralSymbols,
  type ProjectGraphSymbolSource,
  type WorkspaceProjectGraphResult,
} from '@codepapr/core';
import type {
  WorkspaceListEntry,
  WorkspaceMapFileSummary,
  WorkspaceMapSymbolSummary,
  WorkspaceProjectMapResult,
} from './workspaceToolUtils';

import {
  detectProjectMapLanguage, extractPatternSymbols, STRUCTURAL_AST_FAMILIES, stubPatternFamily,
} from './projectMapPatterns';

export {
  detectProjectMapLanguage, extractPatternSymbols, STRUCTURAL_AST_FAMILIES,
  stubPatternFamily, TYPESCRIPT_AST_FAMILIES, type ProjectMapStubFamily,
} from './projectMapPatterns';

export interface BuildWorkspaceProjectMapParams {
  rootRelativePath?: string;
  entries: WorkspaceListEntry[];
  fileContents: Record<string, { content: string; bytes: number }>;
  symbolOverrides?: Record<string, WorkspaceMapSymbolSummary[] | null | undefined>;
  maxTreeEntries?: number;
  maxStubsPerFile?: number;
  truncated?: boolean;
}

export interface BuildWorkspaceProjectGraphParams {
  projectMap: WorkspaceProjectMapResult;
  entries: WorkspaceListEntry[];
  fileContents: Record<string, { content: string; bytes: number }>;
  symbolOverrides?: Record<string, WorkspaceMapSymbolSummary[] | null | undefined>;
  maxEdges?: number;
}

const INSIGHT_IGNORED_PATH_SEGMENTS = new Set([
  '.git',
  '.pytest_cache',
  '.swiftpm',
  '.venv',
  '__pycache__',
  '.build',
  'build',
  'coverage',
  'deriveddata',
  'dist',
  'node_modules',
  'out',
  'pods',
  'release',
  'target',
  'vendor',
  'venv',
  '.godot',
  '.mono',
  'obj',
  'bin',
  '.ds_store',
  'thumbs.db',
]);

function normalizeRootLabel(rootRelativePath: string | undefined): string {
  const trimmed = rootRelativePath?.trim();
  return trimmed ? trimmed.replace(/^\.\//, '') : '.';
}

export { normalizeRootLabel };

function stripRootPrefix(path: string, rootRelativePath: string | undefined): string {
  const normalizedRoot = normalizeRootLabel(rootRelativePath);
  if (normalizedRoot === '.') return path;
  if (path === normalizedRoot) return '';
  const prefix = `${normalizedRoot}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function pathSegments(path: string): string[] {
  return path
    .split('/')
    .map((segment) => segment.trim().toLowerCase())
    .filter(Boolean);
}

export function isInsightIgnoredPath(path: string): boolean {
  return pathSegments(path).some((segment) => INSIGHT_IGNORED_PATH_SEGMENTS.has(segment));
}

export function extractSyncProjectMapSymbols(
  path: string,
  content: string,
  maxSymbols: number,
  symbolOverride: WorkspaceMapSymbolSummary[] | null | undefined,
  hasOverride: boolean,
): WorkspaceMapSymbolSummary[] {
  if (hasOverride) {
    return symbolOverride ?? [];
  }
  const family = stubPatternFamily(path);
  if (!family) return [];
  if (STRUCTURAL_AST_FAMILIES.has(family)) {
    try {
      const symbols = extractStructuralSymbols(path, content);
      if (symbols.length > 0) {
        return symbols.slice(0, maxSymbols);
      }
    } catch {
      /* fallback below */
    }
  }
  try {
    return extractPatternSymbols(path, content, maxSymbols);
  } catch {
    return [];
  }
}

export function isProjectGraphContextCandidate(path: string, content: string): boolean {
  const lowerPath = path.toLowerCase();
  if (isInsightIgnoredPath(path)) return false;
  return (
    /(^|\/)(main|index|app|program|server|client|entry|bootstrap|cli)\./.test(lowerPath) ||
    /^[\t ]*(?:@testable[\t ]+)?(?:import|export|use|using|extern\s+crate|(?:pub\s+)?mod)\b/m.test(content) ||
    /\b(?:import|require(?:_relative)?)\s*\(/.test(content) ||
    /^[\t ]*require(?:_relative)?[\t ]+['"]/m.test(content) ||
    /^[\t ]*from\s+[.\w]+\s+import\b/m.test(content) ||
    /^[\t ]*#\s*include\b/m.test(content)
  );
}

export function buildWorkspaceTree(
  entries: readonly WorkspaceListEntry[],
  rootRelativePath: string | undefined,
  maxTreeEntries: number,
): { tree: string; truncated: boolean } {
  const root = normalizeRootLabel(rootRelativePath);
  const lines = [root];
  let truncated = false;
  for (const entry of entries) {
    const localPath = stripRootPrefix(entry.path, rootRelativePath);
    if (!localPath) continue;
    if (lines.length >= maxTreeEntries + 1) {
      truncated = true;
      break;
    }
    const depth = Math.max(0, localPath.split('/').length - 1);
    lines.push(`${'  '.repeat(depth)}- ${entry.name}${entry.isDir ? '/' : ''}`);
  }
  return { tree: lines.join('\n'), truncated };
}

export function buildWorkspaceProjectMapSync(
  params: BuildWorkspaceProjectMapParams,
): WorkspaceProjectMapResult {
  const treeResult = buildWorkspaceTree(
    [...params.entries].sort((left, right) => left.path.localeCompare(right.path)),
    params.rootRelativePath,
    Math.max(20, params.maxTreeEntries ?? 120),
  );
  const files: WorkspaceMapFileSummary[] = [];
  for (const [path, file] of Object.entries(params.fileContents)) {
    const language = detectProjectMapLanguage(path);
    const hasOverride = Object.prototype.hasOwnProperty.call(params.symbolOverrides ?? {}, path);
    const symbols = extractSyncProjectMapSymbols(
      path,
      file.content,
      params.maxStubsPerFile ?? Number.MAX_SAFE_INTEGER,
      hasOverride ? (params.symbolOverrides?.[path] ?? null) : undefined,
      hasOverride,
    );
    const stubs = symbols.map((s) => s.signature);
    if (!language || (!hasOverride && stubs.length === 0)) continue;
    files.push({ path, language, bytes: file.bytes, symbols, stubs });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return {
    root: normalizeRootLabel(params.rootRelativePath),
    tree: treeResult.tree,
    files,
    truncated: Boolean(params.truncated) || treeResult.truncated,
  };
}

function resolveSymbolSource(
  path: string,
  overrides: Record<string, WorkspaceMapSymbolSummary[] | null | undefined>,
): ProjectGraphSymbolSource {
  if (Object.prototype.hasOwnProperty.call(overrides, path)) {
    return 'lsp';
  }
  const family = stubPatternFamily(path);
  return family && STRUCTURAL_AST_FAMILIES.has(family) ? 'ast' : 'pattern';
}

export function buildWorkspaceProjectGraph(
  params: BuildWorkspaceProjectGraphParams,
): WorkspaceProjectGraphResult {
  const overrides = params.symbolOverrides ?? {};
  const projectGraphFiles = new Map(
    params.projectMap.files.map((file) => [
      file.path,
      { ...file, symbolSource: file.symbolSource ?? resolveSymbolSource(file.path, overrides) },
    ] as const),
  );

  for (const [path, file] of Object.entries(params.fileContents)) {
    if (projectGraphFiles.has(path) || !isProjectGraphContextCandidate(path, file.content)) {
      continue;
    }
    const language = detectProjectMapLanguage(path);
    if (!language) continue;
    projectGraphFiles.set(path, {
      path,
      language,
      bytes: file.bytes,
      symbols: overrides[path] ?? [],
      stubs: [],
      symbolSource: resolveSymbolSource(path, overrides),
    });
  }

  return buildCoreWorkspaceProjectGraph({
    root: params.projectMap.root,
    tree: params.projectMap.tree,
    files: [...projectGraphFiles.values()],
    allFiles: params.entries,
    fileContents: params.fileContents,
    maxEdges: params.maxEdges,
    truncated: params.projectMap.truncated,
  });
}
