import { invoke } from '@tauri-apps/api/core';
import { EXPLORER_DEPTH } from '../components/insights/graphInputs';

interface Entry {
  path: string;
  name: string;
  isDir: boolean;
  bytes: number;
  hasChildren?: boolean;
  mtimeMs?: number;
}

interface Range { start: number; total: number }
export interface Listing { entries: Entry[]; truncated: boolean; page?: Range }
export interface DirectoryPage extends Range { path: string; end: number; first: Entry; last: Entry }
export interface PageCursor { direction: 'before' | 'after' | 'from'; name: string; isDir: boolean }
export interface Tree extends Listing { workspace: string; loaded: string[]; pages: DirectoryPage[] }

export const EMPTY: Tree = { workspace: '', entries: [], loaded: [], pages: [], truncated: false };
export const list = (workspacePath: string, dir: string, page?: PageCursor) =>
  invoke<Listing>('list_workspace_files', {
    workspacePath, relativePath: dir || undefined, maxDepth: dir ? 2 : EXPLORER_DEPTH,
    page: page ?? { direction: 'first' },
  });

// Read the same window again even if siblings were added or removed before it.
export function refreshPage(dir: Listing | undefined): PageCursor | undefined {
  if (!dir?.page?.start || !dir.entries.length) return;
  const { name, isDir } = dir.entries[0];
  return { direction: 'from', name, isDir };
}

export function snapshot(workspace: string, root: Listing, subtrees: Map<string, Listing>): Tree {
  const files = new Map<string, Entry>();
  const pages: DirectoryPage[] = [];
  let truncated = false;
  function add(dir: string, listing: Listing) {
    const { entries, page } = listing;
    for (const entry of entries) files.set(entry.path, entry);
    truncated ||= listing.truncated;
    if (page && entries.length) {
      pages.push({ ...page, path: dir, end: page.start + entries.length, first: entries[0], last: entries[entries.length - 1] });
    }
  }
  add('', root);
  const loaded: string[] = [];
  for (const path of [...subtrees.keys()].sort()) {
    // A deleted or renamed parent cannot leave ghost descendants in the tree.
    const parent = files.get(path);
    if (!parent?.isDir || parent.hasChildren === false) {
      subtrees.delete(path);
      continue;
    }
    add(path, subtrees.get(path)!);
    loaded.push(path);
  }
  return { workspace, entries: [...files.values()], loaded, truncated, pages };
}

// Native listings and subtree keys are ordered. Compare their fields directly:
// serializing and sorting every entry on each focus event scales poorly.
export function sameTree(a: Tree, b: Tree) {
  return a.workspace === b.workspace && a.truncated === b.truncated &&
    a.pages.length === b.pages.length && a.pages.every((page, i) => {
      const next = b.pages[i];
      return page.path === next.path && page.start === next.start && page.end === next.end && page.total === next.total;
    }) &&
    a.loaded.length === b.loaded.length && a.loaded.every((path, i) => path === b.loaded[i]) &&
    a.entries.length === b.entries.length && a.entries.every((e, i) => {
      const next = b.entries[i];
      return e.path === next.path && e.name === next.name && e.isDir === next.isDir &&
        e.bytes === next.bytes && e.mtimeMs === next.mtimeMs && e.hasChildren === next.hasChildren;
    });
}
