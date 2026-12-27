import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { errorMessage } from '@codepapr/common';
import { useAgentStore } from '../store/agentStore';
import { watchWorkspace } from './workspaceWatcher';
import { EMPTY, list, refreshPage, sameTree, snapshot, type Listing, type PageCursor, type Tree } from './workspaceTreeListing';

type Load = (dir: string, page?: PageCursor, active?: () => boolean) => Promise<boolean>;

export function useWorkspaceTree(workspace: string, expanded: string[]) {
  const [tree, setTree] = useState(EMPTY);
  const [folderError, setFolderError] = useState('');
  const [pending, setPending] = useState(false);
  const [generation, reload] = useState(0);
  const [pageRevision, setPageRevision] = useState(0);
  const visible = useRef(expanded);
  visible.current = expanded;
  const loadChild = useRef<Load>();

  useEffect(() => {
    setTree(EMPTY);
    setFolderError('');
    setPending(!!workspace);
    if (!workspace) return;
    let stopped = false;
    let reading = false;
    let requested = false;
    let filesChanged = false;
    let revision = 0;
    let root: Listing | undefined;
    let current: Tree = EMPTY;
    const subtrees = new Map<string, Listing>();
    const requests = new Map<string, { key: string; promise: Promise<boolean>; active?: () => boolean }>();

    function invalidateContent() {
      useAgentStore.getState().noteWorkspaceMutation(undefined, { scheduleDiagnostics: false, autoRepair: false });
    }

    function apply(notify: boolean) {
      if (!root || stopped) return;
      const next = snapshot(workspace, root, subtrees);
      if (sameTree(next, current)) return;
      if (notify && current.workspace === workspace) invalidateContent();
      current = next;
      setTree(next);
    }

    async function refresh(changed = false) {
      if (stopped) return;
      filesChanged ||= changed;
      if (reading) {
        requested = true;
        return;
      }
      reading = true;
      try {
        do {
          requested = false;
          // A native event may concern a deep file outside our listing, or a
          // same-size replacement preserving mtime. Plain focus still uses sameTree.
          const notified = filesChanged;
          filesChanged = false;
          if (notified) {
            revision++;
            invalidateContent();
          }
          const previousRoot = root;
          const before = new Map(subtrees);
          const dirs = [...before.keys()].filter((dir) => visible.current.includes(dir));
          const [first, ...children] = await Promise.all([
            list(workspace, '', refreshPage(previousRoot)),
            ...dirs.map((dir) => list(workspace, dir, refreshPage(before.get(dir)))
              .catch((reason) => ({ error: errorMessage(reason) }))),
          ]);
          if (stopped) return;
          // A manual page turn can complete while the watcher is reading.
          if (root === previousRoot) root = first;
          // A collapsed branch will be loaded again on expansion.
          for (const [path, previous] of before) {
            if (subtrees.get(path) === previous && !visible.current.includes(path)) subtrees.delete(path);
          }
          const errors = new Map<string, string>();
          dirs.forEach((dir, index) => {
            const result = children[index];
            if (!visible.current.includes(dir) || before.get(dir) !== subtrees.get(dir)) return;
            if ('error' in result) {
              subtrees.delete(dir);
              errors.set(dir, `${dir}: ${result.error}`);
            } else {
              subtrees.set(dir, result);
            }
          });
          apply(!notified && !filesChanged);
          // A rename on a different page can leave this page (and total)
          // unchanged. Retry a pending selection without rebuilding the tree.
          if (notified && current.pages.length) setPageRevision(v => v + 1);
          // A directory removed from the fresh root is not a read failure.
          const failed = errors.size && current.entries.find((entry) => entry.isDir && errors.has(entry.path));
          setFolderError(failed ? errors.get(failed.path)! : '');
        } while (requested && !stopped);
      } catch (reason) {
        if (!stopped) setFolderError(errorMessage(reason));
      } finally {
        reading = false;
        if (!stopped) {
          setPending(false);
          if (requested) void refresh();
        }
      }
    }

    loadChild.current = (dir, page, active) => {
      const at = revision;
      const key = page ? JSON.stringify(page) : '';
      const valid = () => active?.() !== false && (page?.direction !== 'from' || at === revision);
      const pending = requests.get(dir);
      if (pending?.key === key && pending.active?.() !== false) return pending.promise;
      const currentRequest = () => !stopped && requests.get(dir)?.promise === promise && valid();
      const promise: Promise<boolean> = list(workspace, dir, page).then((result) => {
        if (!currentRequest()) return false;
        // A missing selection must not jump to an unrelated page.
        if (page?.direction === 'from') {
          const target = dir ? `${dir}/${page.name}` : page.name;
          if (!result.entries.some(e => e.path === target && e.isDir === page.isDir)) return false;
        }
        if (dir) subtrees.set(dir, result);
        else root = result;
        apply(false);
        setFolderError('');
        // A watch notification may have arrived after this read started.
        // Keep an explicit turn and refresh its new anchor, not the old one.
        if (page && at !== revision) void refresh();
        return !dir || subtrees.has(dir);
      }).catch((reason) => {
        if (currentRequest()) setFolderError(dir ? `${dir}: ${errorMessage(reason)}` : errorMessage(reason));
        return false;
      }).finally(() => {
        if (requests.get(dir)?.promise === promise) requests.delete(dir);
      });
      requests.set(dir, { key, promise, active: valid });
      return promise;
    };

    const stop = watchWorkspace(workspace, refresh);
    void refresh();
    return () => {
      stopped = true;
      loadChild.current = undefined;
      stop();
    };
  }, [workspace, generation]);

  // Only the default project can be recreated automatically. Never replace a
  // missing user-selected project or loop if the recreated folder stays unreadable.
  const recovered = useRef<string>();
  useEffect(() => {
    if (!folderError || !workspace) {
      if (tree.workspace === workspace) recovered.current = undefined;
      return;
    }
    if (tree.workspace === workspace || recovered.current === workspace) return;
    let active = true;
    void invoke<{ path: string }>('ensure_default_project').then((result) => {
      if (!active || result?.path !== workspace) return;
      recovered.current = workspace;
      reload((v) => v + 1);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [folderError, workspace, tree.workspace]);

  const loadDirectoryChildren = useCallback<Load>((...args) => loadChild.current?.(...args) ?? Promise.resolve(false), []);
  const matching = tree.workspace === workspace;
  return {
    entries: matching ? tree.entries : EMPTY.entries,
    pages: matching ? tree.pages : EMPTY.pages,
    pageRevision,
    loadedDirectories: matching ? tree.loaded : EMPTY.loaded,
    treeTruncated: matching && tree.truncated,
    isLoadingTree: !!workspace && (pending || (!matching && !folderError)),
    folderError, setFolderError, loadDirectoryChildren, retry: () => reload((v) => v + 1),
  };
}
