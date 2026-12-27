import type { WorkspaceEntry } from './types';
import { detectPlatform } from '../../utils/pathComparison';
import { workspacePathKey } from '../../utils/workspaceIdentity';

export function upsertRecentWorkspace(
  recent: WorkspaceEntry[],
  path: string,
): WorkspaceEntry[] {
  const normalizedPath = path.trim();
  if (!normalizedPath) {
    return recent;
  }
  const separators = normalizedPath.startsWith('/') && detectPlatform() !== 'win32' ? '/' : /[\\/]/;
  const name = normalizedPath.split(separators).filter(Boolean).pop() ?? normalizedPath;
  // The native list also resolves ambiguous case differences. Offline,
  // only consolidate spellings known to identify the same directory.
  const key = workspacePathKey(normalizedPath);
  const matches = (entry: WorkspaceEntry) => workspacePathKey(entry.path) === key;
  const existing = recent.filter(matches);
  const updated: WorkspaceEntry = {
    ...existing[0], path: normalizedPath, name, lastOpenedAt: Date.now(),
    pinned: existing.some(entry => entry.pinned),
  };
  return [updated, ...recent.filter(entry => !matches(entry))].slice(0, 10);
}

export function sortRecentWorkspaces(recent: WorkspaceEntry[]): WorkspaceEntry[] {
  const pinned = recent.filter((e) => e.pinned);
  const unpinned = recent.filter((e) => !e.pinned);
  unpinned.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
  return [...pinned, ...unpinned];
}
