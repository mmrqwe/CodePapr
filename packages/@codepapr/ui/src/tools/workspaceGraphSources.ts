import { sha256 } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import { graphBatches } from './graphBatches';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { isLspFamilyEnabled } from '../utils/lspFamilies';
import type { InsightCacheSettings } from '../utils/projectGraphCacheKey';
import { waitForTask, yieldToMainThread } from '../utils/taskScheduling';
import { selectProjectMapFiles, type WorkspaceListEntry } from './workspaceToolUtils';

type FileInput = { content: string; bytes: number };
type ReadResult = FileInput & { path: string; digest?: string; truncated?: boolean; truncatedByBytes?: boolean; truncatedByRange?: boolean };
type Limits = Pick<InsightCacheSettings, 'insightMaxFileBytes' | 'insightMaxSourceFiles' | 'disabledFamilies'>;

// Module declarations are metadata, not source files. Only request the
// nearest declaration for each selected package, without consuming a slot.
function goDeclarations(entries: WorkspaceListEntry[], selected: WorkspaceListEntry[]) {
  const needed = new Set<WorkspaceListEntry>();
  const goFiles = selected.filter(({ path }) => path.endsWith('.go'));
  if (!goFiles.length) return needed;
  const modules = new Map(entries.filter((e) => !e.isDir && e.name === 'go.mod').map((e) => [e.path, e]));
  for (const { path } of goFiles) {
    const parts = path.split('/');
    parts.pop();
    while (true) {
      const mod = modules.get(parts.length ? parts.join('/') + '/go.mod' : 'go.mod');
      if (mod) needed.add(mod);
      if (mod || !parts.length) break;
      parts.pop();
    }
  }
  return needed;
}

function graphSourcePaths(entries: WorkspaceListEntry[], limits: Limits) {
  const { insightMaxFileBytes: maxBytes, insightMaxSourceFiles: maxFiles } = limits;
  const files = selectProjectMapFiles(entries, undefined, Number.MAX_SAFE_INTEGER);
  const selected = files.filter((entry) => entry.bytes <= maxBytes).slice(0, maxFiles);
  const modules = goDeclarations(entries, selected);
  const sources = [...selected, ...[...modules].filter(mod => mod.bytes <= maxBytes)];
  const paths = sources.map(entry => entry.path);
  return { sources, paths, selected, limited: selected.length < files.length || paths.length < selected.length + modules.size };
}

function sourceFingerprint(paths: string[], digests: Map<string, string>) {
  if (!paths.length || paths.some(path => !digests.has(path))) return undefined;
  return sha256(JSON.stringify(paths.map(path => [path, digests.get(path)])));
}

// On a potential cache hit, verify only the sources that contributed to the
// graph. The host returns digests instead of retransmitting every file.
export async function graphSourcesMatch(
  workspacePath: string, entries: WorkspaceListEntry[], limits: Limits, signal: AbortSignal, expected: string,
) {
  const { sources, paths } = graphSourcePaths(entries, limits);
  const digests = new Map<string, string>();
  const batches = graphBatches(sources, 128, source => source.bytes, 12_000_000);
  const read = (files: WorkspaceListEntry[]) => waitForTask(() =>
    invoke<ReadResult[]>('read_text_files_batch', {
      workspacePath, relativePaths: files.map(file => file.path), maxBytes: limits.insightMaxFileBytes, digestOnly: true,
    }), signal);
  for (let i = 0; i < batches.length; i += 3) {
    const results = await Promise.all(batches.slice(i, i + 3).map(read));
    signal.throwIfAborted();
    for (const files of results) {
      for (const file of files) {
        if (file.truncated || !file.digest) return false;
        digests.set(file.path, file.digest);
      }
    }
  }
  return sourceFingerprint(paths, digests) === expected;
}

async function readSourceBatch(
  workspacePath: string, relativePaths: string[], maxBytes: number, signal: AbortSignal,
) {
  try {
    return await waitForTask(() =>
      invoke<ReadResult[]>('read_text_files_batch', { workspacePath, relativePaths, maxBytes }), signal);
  } catch {
    // Older hosts may not provide batches. Keep useful individual reads.
    const results: ReadResult[] = [];
    for (const relativePath of relativePaths) {
      signal.throwIfAborted();
      const result = await waitForTask(() =>
        invoke<ReadResult>('read_text_file', { workspacePath, relativePath, maxBytes }), signal).catch(() => null);
      if (result) results.push({ ...result, path: relativePath });
    }
    return results;
  }
}

export async function readGraphSources(
  workspacePath: string, entries: WorkspaceListEntry[], limits: Limits, signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { insightMaxFileBytes: maxBytes, disabledFamilies } = limits;
  const { sources, paths, selected, limited } = graphSourcePaths(entries, limits);
  const digests = new Map<string, string>();
  const fileContents: Record<string, FileInput> = {};
  const lspContents: Record<string, FileInput> = {};
  const disabled = disabledFamilies?.split(',') ?? [];
  const collect = ({ path, content, bytes, digest, truncated, truncatedByBytes, truncatedByRange }: ReadResult) => {
    if (truncated || truncatedByBytes || truncatedByRange || bytes > maxBytes) return;
    if (digest) digests.set(path, digest);
    fileContents[path] = { content, bytes };
    if (/(^|\/)go\.mod$/.test(path)) return;
    const language = lspLanguageFromPath(path);
    if (language && isLspFamilyEnabled(disabled, language)) lspContents[path] = fileContents[path];
  };
  const batches = graphBatches(sources, 30, source => source.bytes);
  for (let i = 0; i < batches.length; i += 3) {
    signal.throwIfAborted();
    const group = batches.slice(i, i + 3);
    const results = await Promise.all(group.map(batch =>
      readSourceBatch(workspacePath, batch.map(file => file.path), maxBytes, signal)));
    signal.throwIfAborted();
    // Merge in selection order even when IPC replies arrive out of order.
    results.forEach((files, index) => {
      const byPath = new Map(files.map(file => [file.path, file]));
      for (const entry of group[index]) {
        const result = byPath.get(entry.path);
        if (result) collect(result);
      }
    });
    if (i + 3 < batches.length) await yieldToMainThread(8);
  }
  const read = selected.filter((entry) => fileContents[entry.path]).length;
  const cacheable = paths.every((path) => !!fileContents[path]);
  const truncated = !cacheable || limited;
  const sourceKey = cacheable ? sourceFingerprint(paths, digests) : undefined;
  return { fileContents, lspContents, read, requested: selected.length, truncated, cacheable, sourceKey };
}
