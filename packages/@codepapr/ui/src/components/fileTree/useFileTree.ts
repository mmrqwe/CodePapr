import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWorkspaceTree } from '../../hooks/useWorkspaceTree';
import type { DirectoryPage } from '../../hooks/workspaceTreeListing';
import type { PreviewLocation } from '../../utils/projectDiagnosticLocations';
import { buildFileTree, collectAncestorDirectories, flattenVisibleFileTree, hasSamePathSet } from '../../utils/fileTree';

export function useFileTree(workspace: string, selectedPath: string | null, selection?: PreviewLocation | null) {
  const [directories, setDirectories] = useState<string[]>([]);
  const expanded = useMemo(() => new Set(directories), [directories]);
  const open = useMemo(() => directories.filter(dir =>
    collectAncestorDirectories(dir).every(path => expanded.has(path))), [directories, expanded]);
  const tree = useWorkspaceTree(workspace, open);
  const { entries, pages, pageRevision, loadedDirectories, loadDirectoryChildren, isLoadingTree, folderError, treeTruncated } = tree;
  const [pageJump, setPageJump] = useState<{ parent: string }>();
  const nodes = useMemo(() => buildFileTree(entries), [entries]);
  const visibleRows = useMemo(() => flattenVisibleFileTree(nodes, expanded), [nodes, expanded]);
  const { entryByPath, parents, directoryCount } = useMemo(() => {
    const entryByPath = new Map<string, typeof entries[number]>();
    const parents = new Set<string>();
    let directoryCount = 0;
    for (const entry of entries) {
      entryByPath.set(entry.path, entry);
      if (entry.isDir) directoryCount++;
      const slash = entry.path.lastIndexOf('/');
      if (slash > 0) parents.add(entry.path.slice(0, slash));
    }
    return { entryByPath, parents, directoryCount };
  }, [entries]);

  // Follow an external selection across watcher refreshes until the user
  // explicitly folds a branch or navigates to a different page.
  const pending = useRef<string | null>(null);
  const navigation = useRef(0);
  useEffect(() => {
    navigation.current++;
    pending.current = selectedPath;
  }, [workspace, selectedPath, selection, isLoadingTree]);

  useEffect(() => {
    const ready = (path: string) => {
      const entry = entryByPath.get(path);
      return entry?.isDir && (parents.has(path) || loadedDirectories.includes(path) || entry.hasChildren === false);
    };
    // When the root listing crosses its cap, a previously expanded branch
    // can become lazy. Keep its expansion state until the targeted read lands.
    const load = new Set<string>();
    if (treeTruncated && !isLoadingTree && !folderError) {
      for (const path of open) {
        if (entryByPath.get(path)?.isDir && !ready(path)) load.add(path);
      }
    }
    const reveal: string[] = [];
    const target = pending.current;
    if (target && !isLoadingTree && !folderError && entries.length) {
      for (const path of [...collectAncestorDirectories(target), target]) {
        if (!entryByPath.has(path)) {
          const split = path.lastIndexOf('/');
          const dir = split < 0 ? '' : path.slice(0, split);
          if (pages.some(page => page.path === dir)) {
            // Jump directly to a missing child. Never walk pages searching
            // for a path which may be new, filtered out or already gone.
            const version = navigation.current;
            void loadDirectoryChildren(dir, {
              direction: 'from', name: path.slice(split + 1), isDir: path !== target,
            }, () => navigation.current === version);
          }
          break;
        }
        if (path === target || !entryByPath.get(path)?.isDir) break;
        if (!ready(path)) {
          load.add(path);
          break;
        }
        reveal.push(path);
      }
    }
    for (const path of load) void loadDirectoryChildren(path);
    setDirectories((previous) => {
      const next = previous.filter(path => ready(path) || load.has(path) ||
        (load.size > 0 && collectAncestorDirectories(path).some(parent => load.has(parent))));
      for (const path of reveal) if (!next.includes(path)) next.push(path);
      return hasSamePathSet(previous, next) ? previous : next;
    });
  }, [selectedPath, selection, entries, pages, pageRevision, entryByPath, parents, loadedDirectories, loadDirectoryChildren,
    isLoadingTree, folderError, treeTruncated, open]);

  const turnPage = useCallback(async (page: DirectoryPage, direction: 'before' | 'after') => {
    pending.current = null;
    const version = ++navigation.current;
    const { name, isDir } = direction === 'before' ? page.first : page.last;
    const active = () => version === navigation.current;
    if (await loadDirectoryChildren(page.path, { direction, name, isDir }, active) && active()) {
      setPageJump({ parent: page.path });
    }
  }, [loadDirectoryChildren]);

  const toggleDirectory = useCallback(async (path: string) => {
    navigation.current++;
    pending.current = null;
    if (expanded.has(path)) {
      setDirectories((current) => current.filter((dir) => dir !== path));
      return;
    }
    // Refresh previously lazy-loaded branches after a collapse. On failure
    // leave them closed so another click retries instead of showing old rows.
    const needsLoad = loadedDirectories.includes(path) ||
      (!parents.has(path) && entryByPath.get(path)?.hasChildren !== false);
    if (needsLoad && !await loadDirectoryChildren(path)) return;
    setDirectories((current) => current.includes(path) ? current : [...current, path]);
  }, [expanded, loadedDirectories, parents, entryByPath, loadDirectoryChildren]);

  const visiblePages = useMemo(() => pages.filter(page => !page.path || open.includes(page.path)), [pages, open]);
  return { ...tree, entryByPath, directoryCount, visibleRows, expanded, toggleDirectory, visiblePages, turnPage, pageJump };
}
