import { useCallback, useMemo, useState } from 'react';
import type { GitStatusFile, GitStatusSummary } from '../../tools/workspaceToolUtils';
import { isUntrackedGitFile, listAllChangedGitFiles } from '../../utils/workspaceGitPanel';

const PAGE_SIZE = 24;

// A file can be renamed again between two watcher notifications. Both sides
// of a rename become commit pathspecs, so the selection must cover both.
function fileKey(file: GitStatusFile) {
  return [file.path, file.originalPath, file.indexStatus, file.worktreeStatus].join('\0');
}

export function useGitSelection(status: GitStatusSummary | null) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [included, setIncluded] = useState<Set<string> | null>(null);
  const changed = useMemo(() => status?.available && status.isRepo
    ? listAllChangedGitFiles(status.files) : [], [status]);
  const canDiscard = useMemo(() => changed.some(file => !isUntrackedGitFile(file)), [changed]);
  const visible = useMemo(() => changed.slice(0, limit), [changed, limit]);
  const visibleKeys = useMemo(() => new Set(visible.map(fileKey)), [visible]);
  const selected = useMemo(() => included === null
    ? visible : visible.filter(file => included.has(fileKey(file))), [visible, included]);
  const selectedPaths = useMemo(() => new Set(selected.map(file => file.path)), [selected]);

  // Initially select visible files. Once the user edits the message or selection,
  // never include a new or previously hidden path just because the status changed.
  function pinSelection() {
    setIncluded(current => current ?? visibleKeys);
  }
  const toggle = useCallback((path: string) => {
    const file = visible.find(item => item.path === path);
    if (!file) return;
    const key = fileKey(file);
    setIncluded(current => {
      const next = new Set(current ?? visibleKeys);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, [visible, visibleKeys]);
  const allSelected = selected.length > 0 && selected.length === visible.length;

  return {
    visible, selected, selectedPaths, allSelected, pinSelection, toggle, canDiscard,
    total: changed.length, hidden: changed.length - visible.length,
    toggleAll: () => setIncluded(allSelected ? new Set() : visibleKeys),
    loadMore: () => setLimit(value => value + PAGE_SIZE),
    reset: () => setIncluded(null),
  };
}
