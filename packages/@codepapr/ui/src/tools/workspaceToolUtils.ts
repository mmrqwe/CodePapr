import type { WorkspaceProjectGraphResult, ProjectGraphSymbolSource } from '@codepapr/core';
import { yieldToMainThread } from '../utils/taskScheduling';
import {
  buildWorkspaceTree,
  detectProjectMapLanguage,
  isInsightIgnoredPath,
  normalizeRootLabel,
  stubPatternFamily,
  type BuildWorkspaceProjectMapParams,
} from './workspaceProjectGraphShared';
import { extractGraphSymbols } from './projectMapDispatch';
export { extractProjectMapSymbols, extractCodeStubs, getOrCreateDispatcher, unifiedToSummary } from './projectMapDispatch';

export {
  buildWorkspaceProjectGraph,
  buildWorkspaceProjectMapSync,
  detectProjectMapLanguage,
} from './workspaceProjectGraphShared';

export interface WorkspaceListEntry {
  path: string;
  name: string;
  isDir: boolean;
  bytes: number;
  mtimeMs?: number;
}

export interface WorkspaceMapSymbolSummary {
  name: string;
  kind: string;
  signature: string;
  line: number;
  character?: number;
  endLine?: number;
  endCharacter?: number;
  containerName?: string;
  exported: boolean;
  async?: boolean;
}

export interface WorkspaceMapFileSummary {
  path: string;
  language: string;
  bytes: number;
  symbols: WorkspaceMapSymbolSummary[];
  stubs: string[];
  symbolSource?: ProjectGraphSymbolSource;
}

export interface WorkspaceProjectMapResult {
  root: string;
  tree: string;
  files: WorkspaceMapFileSummary[];
  truncated: boolean;
}

export interface GitStatusFile {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  originalPath?: string;
  isUntracked?: boolean;
}

export interface GitStatusSummary {
  available: boolean;
  isRepo: boolean;
  branch?: string;
  repoRoot?: string;
  files: GitStatusFile[];
  raw: string;
  message?: string;
}

export interface GitDiffSummary {
  available: boolean;
  isRepo: boolean;
  staged: boolean;
  pathspecs: string[];
  stat: string;
  diff: string;
  truncated: boolean;
  message?: string;
}

export interface CommandResultLike {
  status: number | null;
  stdout: string;
  stderr: string;
}

export {
  applySearchReplaceDiff,
  applySearchReplacePatch,
  locateSearchOccurrences,
} from '@codepapr/core';
export type {
  ApplySearchReplaceDiffFile,
  ApplySearchReplaceDiffPatch,
  ApplySearchReplaceDiffResult,
  ApplySearchReplacePatchPlan,
  SearchOccurrenceLocation,
} from '@codepapr/core';

export type { ProjectGraphSymbolSource, WorkspaceProjectGraphResult };

export const PROJECT_MAP_FILE_BYTE_LIMIT = 120_000;

export function filterWorkspaceInsightEntries(
  entries: readonly WorkspaceListEntry[]
): WorkspaceListEntry[] {
  return entries.filter((entry) => !isInsightIgnoredPath(entry.path));
}

function isProjectMapCandidate(entry: WorkspaceListEntry, maxBytes: number): boolean {
  if (entry.isDir || entry.bytes > maxBytes || isInsightIgnoredPath(entry.path)) {
    return false;
  }
  return stubPatternFamily(entry.path) !== undefined;
}

/**
 * 快速判断 entries 中是否存在至少一个源代码文件。
 * 用于在显示 ProjectGraph 加载浮层之前做预判，避免无源码项目（如纯数据目录）
 * 也弹出"正在初始化工作区"浮层。
 */
export function hasAnyProjectMapCandidate(entries: readonly WorkspaceListEntry[], maxBytes?: number): boolean {
  return entries.some((entry) => isProjectMapCandidate(entry, maxBytes || PROJECT_MAP_FILE_BYTE_LIMIT));
}

function projectMapPriority(path: string): number {
  const lower = path.toLowerCase();
  let score = lower.split('/').length * 10 + lower.length;
  if (/(^|\/)(src|packages|app|lib|server|client)\//.test(lower)) score -= 30;
  if (/(^|\/)(agent|session|app|main|index|router|store)\./.test(lower)) score -= 20;
  if (/test|spec/.test(lower)) score += 20;
  return score;
}

export function selectProjectMapFiles(
  entries: readonly WorkspaceListEntry[],
  maxFiles: number = Number.MAX_SAFE_INTEGER,
  maxBytes: number = PROJECT_MAP_FILE_BYTE_LIMIT,
): WorkspaceListEntry[] {
  return entries
    .filter((entry) => isProjectMapCandidate(entry, maxBytes))
    .sort((left, right) => {
      const scoreDiff = projectMapPriority(left.path) - projectMapPriority(right.path);
      return scoreDiff !== 0 ? scoreDiff : left.path.localeCompare(right.path);
    })
    .slice(0, Math.max(1, maxFiles));
}

export async function buildWorkspaceProjectMap(
  params: BuildWorkspaceProjectMapParams,
  signal?: AbortSignal,
): Promise<WorkspaceProjectMapResult> {
  signal?.throwIfAborted();
  const treeResult = buildWorkspaceTree(
    [...params.entries].sort((left, right) => left.path.localeCompare(right.path)),
    params.rootRelativePath,
    Math.max(20, params.maxTreeEntries ?? 120)
  );

  // Without LSP overrides each source may require an IPC request. Keep the
  // queue here so cancellation can stop before scheduling the remaining files.
  const sources = Object.entries(params.fileContents);
  const files: WorkspaceMapFileSummary[] = [];
  let next = 0;
  let started = performance.now();
  let pause: Promise<void> | undefined;
  const extract = async () => {
    while (next < sources.length) {
      signal?.throwIfAborted();
      // Cached AST imports resolve as microtasks. Give paint and cancel
      // events a turn even when no host requests are needed.
      if (performance.now() - started >= 12) {
        pause ??= yieldToMainThread(24).then(() => {
          started = performance.now();
          pause = undefined;
        });
        await pause;
        continue;
      }
      const [path, file] = sources[next++];
      const language = detectProjectMapLanguage(path);
      if (!language) continue;
      const hasSymbolOverride = Object.prototype.hasOwnProperty.call(params.symbolOverrides ?? {}, path);
      const { symbols, symbolSource } = hasSymbolOverride
        ? { symbols: params.symbolOverrides?.[path] ?? [], symbolSource: 'lsp' as const }
        : await extractGraphSymbols(path, file.content, params.maxStubsPerFile ?? Number.MAX_SAFE_INTEGER);
      const stubs = symbols.map((symbol) => symbol.signature);
      if (!hasSymbolOverride && stubs.length === 0) continue;
      files.push({ path, language, bytes: file.bytes, symbols, stubs, symbolSource });
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, sources.length) }, extract));
  signal?.throwIfAborted();
  files.sort((left, right) => left.path.localeCompare(right.path));

  return {
    root: normalizeRootLabel(params.rootRelativePath),
    tree: treeResult.tree,
    files,
    truncated: Boolean(params.truncated) || treeResult.truncated,
  };
}

export {
  resolveLspReferencePath, createLspProjectGraphEnhancer, enrichWorkspaceProjectGraph,
  DEFAULT_LSP_ENRICH_SYMBOLS, LSP_BATCH_ENRICH_DEADLINE_MS,
} from './workspaceGraphEnrichment';

function combineCommandOutput(stdout: string, stderr: string): string {
  return [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').trim();
}

function isNotGitRepositoryMessage(message: string): boolean {
  return /not a git repository/i.test(message);
}

export function parseGitRepositoryRootCommandResult(result: CommandResultLike): {
  available: boolean;
  isRepo: boolean;
  repoRoot?: string;
  raw: string;
  message?: string;
} {
  const raw = combineCommandOutput(result.stdout, result.stderr);
  if ((result.status ?? 1) !== 0) {
    if (isNotGitRepositoryMessage(raw)) {
      return {
        available: true,
        isRepo: false,
        raw,
        message: '当前工作区不是 Git 仓库。',
      };
    }

    return {
      available: false,
      isRepo: false,
      raw,
      message: raw || 'Git 仓库根读取失败。',
    };
  }

  const repoRoot = result.stdout.trim();
  return {
    available: true,
    isRepo: true,
    ...(repoRoot ? { repoRoot } : {}),
    raw,
  };
}

export function buildGitUnavailableStatus(message: string): GitStatusSummary {
  return {
    available: false,
    isRepo: false,
    files: [],
    raw: '',
    message: (message ?? '').trim() || 'Git 不可用。',
  };
}

export function buildGitUnavailableDiff(message: string, staged: boolean, pathspecs: string[]): GitDiffSummary {
  return {
    available: false,
    isRepo: false,
    staged,
    pathspecs,
    stat: '',
    diff: '',
    truncated: false,
    message: (message ?? '').trim() || 'Git 不可用。',
  };
}

export function parseGitStatusCommandResult(result: CommandResultLike): GitStatusSummary {
  const raw = combineCommandOutput(result.stdout, result.stderr);
  if ((result.status ?? 1) !== 0) {
    if (isNotGitRepositoryMessage(raw)) {
      return {
        available: true,
        isRepo: false,
        files: [],
        raw,
        message: '当前工作区不是 Git 仓库。',
      };
    }

    return {
      available: true,
      isRepo: false,
      files: [],
      raw,
      message: raw || 'Git 状态读取失败。',
    };
  }

  let branch: string | undefined;
  const files: GitStatusFile[] = [];
  const MAX_GIT_STATUS_FILES = 200;

  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }

    if (line.startsWith('## ')) {
      branch = line.slice(3).trim();
      continue;
    }

    if (line.length < 3) {
      continue;
    }

    if (files.length >= MAX_GIT_STATUS_FILES) {
      break;
    }

    const indexStatus = line[0] === ' ' ? '' : line[0];
    const worktreeStatus = line[1] === ' ' ? '' : line[1];
    const target = line.slice(3).trim();
    const [originalPath, path] = target.includes(' -> ')
      ? (target.split(' -> ', 2) as [string, string])
      : [undefined, target];

    files.push({
      path,
      indexStatus,
      worktreeStatus,
      ...(originalPath ? { originalPath } : {}),
    });
  }

  return {
    available: true,
    isRepo: true,
    ...(branch ? { branch } : {}),
    files,
    raw,
    ...(files.length >= MAX_GIT_STATUS_FILES ? { message: `Git 状态文件过多，已截断至前 ${MAX_GIT_STATUS_FILES} 个。` } : {}),
  };
}

export function buildGitDiffSummary(params: {
  staged: boolean;
  pathspecs: string[];
  statResult: CommandResultLike;
  diffResult: CommandResultLike;
  truncationThreshold?: number;
}): GitDiffSummary {
  const raw = [
    combineCommandOutput(params.statResult.stdout, params.statResult.stderr),
    combineCommandOutput(params.diffResult.stdout, params.diffResult.stderr),
  ]
    .filter(Boolean)
    .join('\n')
    .trim();

  if ((params.statResult.status ?? 1) !== 0 || (params.diffResult.status ?? 1) !== 0) {
    if (isNotGitRepositoryMessage(raw)) {
      return {
        available: true,
        isRepo: false,
        staged: params.staged,
        pathspecs: params.pathspecs,
        stat: '',
        diff: '',
        truncated: false,
        message: '当前工作区不是 Git 仓库。',
      };
    }

    return {
      available: true,
      isRepo: false,
      staged: params.staged,
      pathspecs: params.pathspecs,
      stat: '',
      diff: '',
      truncated: false,
      message: raw || 'Git diff 读取失败。',
    };
  }

  const stat = params.statResult.stdout.trim();
  let diff = params.diffResult.stdout.trim();
  const threshold = params.truncationThreshold ?? 190_000;
  const truncated = stat.length + diff.length >= threshold;

  if (truncated) {
    const maxDiffLen = Math.max(1, threshold - stat.length - 200);
    diff = diff.slice(0, maxDiffLen) + '\n\n... [diff 已截断，仅显示前 ' + maxDiffLen + ' 字符]';
  }

  return {
    available: true,
    isRepo: true,
    staged: params.staged,
    pathspecs: params.pathspecs,
    stat,
    diff,
    truncated,
    ...(stat || diff ? {} : { message: 'Git 工作区当前没有可显示的 diff。' }),
  };
}
