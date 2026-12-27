import { invoke } from '@tauri-apps/api/core';
import { waitForTask } from '../../utils/taskScheduling';
import type { Settings } from '../../store/agentStore';
import type { InsightCacheSettings } from '../../utils/projectGraphCacheKey';
import { filterWorkspaceInsightEntries, PROJECT_MAP_FILE_BYTE_LIMIT, type WorkspaceListEntry } from '../../tools/workspaceToolUtils';
export { readGraphSources } from '../../tools/workspaceGraphSources';

// The explorer initially lists only six levels. A graph can include deeper
// folders even when nobody has expanded those rows in the tree yet.
export const EXPLORER_DEPTH = 6;
export const MAX_SCAN_DEPTH = 20; // workspace_fs::MAX_DEPTH
type Entry = WorkspaceListEntry & { hasChildren?: boolean };

function limit(value: number | undefined, fallback = Number.MAX_SAFE_INTEGER) {
  return value && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function graphLimits(settings: Settings): InsightCacheSettings {
  return {
    insightMaxDepth: Math.min(MAX_SCAN_DEPTH, limit(settings.projectGraphMaxDepth)),
    insightMaxSourceFiles: limit(settings.projectGraphMaxFiles),
    insightMaxFileBytes: limit(settings.projectGraphMaxFileBytes, PROJECT_MAP_FILE_BYTE_LIMIT),
    insightMaxSymbols: limit(settings.projectGraphMaxSymbolsPerFile),
    insightMaxEdges: limit(settings.projectGraphMaxEdges),
    insightMaxTreeEntries: limit(settings.projectGraphMaxTreeEntries),
    disabledFamilies: [...(settings.lspDisabledFamilies ?? [])].sort().join(','),
  };
}

const depth = (path: string) => path.split(/[\\/]/).length - 1;

export function hasDeeperFiles(entries: Entry[], maxDepth: number) {
  return maxDepth > EXPLORER_DEPTH && entries.some((e) =>
    e.isDir && e.hasChildren && depth(e.path) === EXPLORER_DEPTH);
}

export async function graphEntries(workspacePath: string, initial: Entry[], maxDepth: number, refresh: boolean, signal?: AbortSignal) {
  let entries = initial;
  let truncated = false;
  if (refresh || hasDeeperFiles(entries, maxDepth)) {
    const result = await waitForTask(() =>
      invoke<{ entries: Entry[]; truncated: boolean }>('list_workspace_files', { workspacePath, maxDepth }), signal);
    entries = result.entries;
    truncated = !!result.truncated;
  }
  const filtered = filterWorkspaceInsightEntries(entries).filter((entry) => depth(entry.path) <= maxDepth);
  return { entries: filtered, truncated };
}
