import { useCallback, useEffect, useRef, useState } from 'react';
import { useAgentStore } from '../store/agentStore';
import type { GitStatusSummary } from '../tools/workspaceToolUtils';
import { buildGitFileSelection, type GitFileSelection } from '../utils/workspaceGitPanel';

interface RefreshOptions {
  workspacePath: string;
  selectedGitFile?: GitFileSelection | null;
  onRefreshGitFile?: (selection: GitFileSelection | null) => void;
}

export function useWorkspaceGitRefresh(
  { workspacePath, selectedGitFile, onRefreshGitFile }: RefreshOptions,
  status: GitStatusSummary | null,
  clearGitFileDiffs: () => void,
) {
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [gitCopyState, setGitCopyState] = useState<{ key: string; success: boolean } | null>(null);
  const mutation = useAgentStore(state => state.workspaceMutationVersion) ?? 0;
  const lastMutation = useRef(mutation);
  const lastStatus = useRef(status);
  const requested = useRef<GitFileSelection | null>(null);

  const reload = useCallback(() => {
    clearGitFileDiffs();
    setGitCopyState(null);
    setRefreshVersion(value => value + 1);
  }, [clearGitFileDiffs]);

  useEffect(() => {
    if (!workspacePath || lastMutation.current === mutation) return;
    lastMutation.current = mutation;
    const timer = setTimeout(reload, 400);
    return () => clearTimeout(timer);
  }, [mutation, workspacePath, reload]);

  function refreshGit() {
    requested.current = selectedGitFile ?? null;
    reload();
  }

  useEffect(() => {
    // Only reconcile a new status response. Opening a comparison or switching
    // tabs must never reapply an older status or navigate back to the editor.
    if (lastStatus.current === status) return;
    lastStatus.current = status;
    const force = selectedGitFile === requested.current;
    requested.current = null;
    if (!selectedGitFile || !onRefreshGitFile || !status?.available || !status.isRepo) return;
    const file = status.files.find(entry => entry.path === selectedGitFile.path);
    if (!file) {
      onRefreshGitFile(null);
      return;
    }
    // File notifications already reload the editor's content. Re-read only
    // after an explicit refresh or a change to the comparison's source paths.
    if (force || file.originalPath !== selectedGitFile.originalPath ||
        file.indexStatus !== selectedGitFile.indexStatus || file.worktreeStatus !== selectedGitFile.worktreeStatus) {
      onRefreshGitFile(buildGitFileSelection(file, selectedGitFile.mode));
    }
  }, [status, selectedGitFile, onRefreshGitFile]);

  return { refreshVersion, refreshGit, gitCopyState, setGitCopyState };
}
