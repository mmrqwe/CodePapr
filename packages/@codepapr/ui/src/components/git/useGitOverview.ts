import { useEffect, useState } from 'react';
import type { GitHistoryEntry } from '@codepapr/common';
import type { GitStatusSummary } from '../../tools/workspaceToolUtils';
import {
  gitBranchList, gitLog, gitStatus as readStatus, snapshotEnsure,
  type GitBranch, type GitLogEntry, type GitStatusResult,
} from '../../utils/snapshot';
import { pushDebugLog } from '../../store/debugLogStore';
import { isSnapshotBusy } from '../../utils/restoreBackup';
import { useWorkspaceGitRefresh } from '../useWorkspaceGitRefresh';
import type { WorkspaceGitPanelProps } from '../WorkspaceGitPanel';

function describeError(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function historyEntry(row: GitLogEntry): GitHistoryEntry {
  const time = new Date(row.timestamp * 1000);
  return {
    hash: row.sha,
    shortHash: row.shortHash,
    committedAt: Number.isFinite(time.valueOf()) ? time.toISOString() : '',
    authorName: row.author,
    refNames: row.refs,
    subject: row.message,
    isHead: row.isHead,
  };
}

function statusSummary(status: GitStatusResult): GitStatusSummary {
  return {
    available: status.available,
    isRepo: status.available && status.isRepo,
    files: (status.entries ?? []).map(({ oldPath, ...file }) => ({
      ...file, originalPath: oldPath ?? undefined,
    })),
    raw: '',
    ...(status.branch ? { branch: status.branch } : {}),
    ...(status.message ? { message: status.message } : {}),
  };
}

// Changes, history and branches have independent failure and refresh paths.
// In particular, paging through the log must not clear a diff or rescan the worktree.
export function useGitOverview(props: WorkspaceGitPanelProps, clearDiffs: () => void) {
  const { workspacePath: path } = props;
  const [gitStatus, setStatus] = useState<GitStatusSummary | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [isLoading, setLoading] = useState(false);
  const [initialized, setInitialized] = useState(0);
  const refresh = useWorkspaceGitRefresh(props, gitStatus, clearDiffs);
  const { refreshVersion } = refresh;

  useEffect(() => {
    if (!path) return;
    let current = true;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    function deferBusy(message?: string | null) {
      if (!isSnapshotBusy(message)) return false;
      // This is still the same repository. Keep the previous file list and
      // selection until a complete read succeeds, without running setup.
      setStatusBusy(true);
      if (attempts < 2) retry = setTimeout(() => { if (current) void update(); }, 300 * ++attempts);
      return true;
    }
    async function update() {
      setLoading(true);
      setStatusBusy(false);
      try {
        let status = await readStatus(path);
        if (!current) return;
        if (!status.available || !status.isRepo) {
          if (deferBusy(status.message)) return;
          // A project can be opened before shadow repository setup completes.
          const init = await snapshotEnsure(path).catch(error => ({ ready: false, error: describeError(error) }));
          if (!current) return;
          if (init?.ready) {
            setInitialized(value => value + 1);
            status = await readStatus(path);
          } else if (init?.error) {
            status = { ...status, message: init.error };
          }
        }
        if (current && !deferBusy(status.message)) setStatus(statusSummary(status));
      } catch (error) {
        if (!current) return;
        const message = describeError(error);
        if (deferBusy(message)) return;
        pushDebugLog('git/error', 'loadGitStatus error', message);
        setStatus({ available: false, isRepo: false, files: [], raw: '', message });
      } finally {
        if (current) setLoading(false);
      }
    }
    void update();
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [path, refreshVersion]);

  const showDetails = !!props.isExpanded;
  const [historyLimit, setHistoryLimit] = useState(20);
  const [historyEntries, setHistory] = useState<GitHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [retryVersion, setRetry] = useState(0);

  useEffect(() => {
    if (!path || !showDetails) return;
    let current = true;
    setHistoryLoading(true);
    setHistoryError('');
    void gitLog(path, historyLimit).then(rows => {
      if (current) setHistory(rows.map(historyEntry));
    }).catch(error => {
      if (!current) return;
      setHistory([]);
      setHistoryError(describeError(error));
    }).finally(() => {
      if (current) setHistoryLoading(false);
    });
    return () => { current = false; };
  }, [path, showDetails, refreshVersion, initialized, historyLimit, retryVersion]);

  const [gitBranches, setBranches] = useState<GitBranch[]>([]);
  const [branchError, setBranchError] = useState('');
  useEffect(() => {
    if (!path || !showDetails) return;
    let current = true;
    setBranchError('');
    void gitBranchList(path).then(branches => {
      if (current) setBranches(branches ?? []);
    }).catch(error => {
      if (!current) return;
      setBranches([]);
      setBranchError(describeError(error));
    });
    return () => { current = false; };
  }, [path, showDetails, refreshVersion, initialized]);

  return {
    ...refresh, gitStatus, gitBranches, isLoading, branchError, statusBusy,
    historyEntries, historyLimit, setHistoryLimit, historyLoading, historyError, setRetry,
  };
}
