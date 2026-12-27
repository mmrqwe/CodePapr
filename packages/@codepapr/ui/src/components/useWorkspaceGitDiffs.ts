import { useCallback, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { GitStatusFile } from '../tools/workspaceToolUtils';
import { gitDiff } from '../utils/snapshot';
import {
  buildSyntheticUntrackedGitDiff,
  gitDiffCacheKey,
  gitStatusCodeForChange,
  type GitDiffMode,
  type GitFileDiffSummary,
} from '../utils/workspaceGitPanel';
import { isIncompletePreview, type ReadFileResult } from './previewFileCache';

async function readDiff(workspacePath: string, file: GitStatusFile, mode: GitDiffMode): Promise<GitFileDiffSummary> {
  const staged = mode === 'staged';
  const pathspecs = file.originalPath ? [file.originalPath, file.path] : [file.path];
  try {
    if (!staged && gitStatusCodeForChange(file) === '??') {
      const source = await invoke<ReadFileResult>('read_text_file', {
        workspacePath,
        relativePath: file.path,
        maxBytes: 180_000,
      });
      return buildSyntheticUntrackedGitDiff(file.path, source.content, 180, isIncompletePreview(source));
    }
    const result = await gitDiff(workspacePath, staged, pathspecs, { literalPaths: true });
    // 旧宿主可能把 [a].txt 当作 glob。不能展示或复制夹带相邻文件的聚合补丁。
    const ambiguous = !result.files?.length && (result.stat || result.diff) && pathspecs.some(path => /[*?[]/.test(path));
    if (ambiguous || result.files?.some(f => !pathspecs.includes(f.path) || (f.oldPath && !pathspecs.includes(f.oldPath)))) {
      return { available: false, isRepo: true, staged, pathspecs, stat: '', diff: '', truncated: false };
    }
    const lineCounts = !result.files?.length ? undefined
      : result.files.some(f => f.lineStatsUnavailable) ? null
      : result.files.reduce((total, f) => ({
        additions: total.additions + f.additions,
        deletions: total.deletions + f.deletions,
      }), { additions: 0, deletions: 0 });
    return {
      available: result.available, isRepo: true, staged, pathspecs,
      lineCounts,
      stat: result.stat, diff: result.diff, truncated: result.truncated,
      ...(result.message ? { message: result.message } : {}),
    };
  } catch (error) {
    return {
      available: false, isRepo: false, staged, pathspecs, stat: '', diff: '', truncated: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function useWorkspaceGitDiffs(workspacePath: string) {
  const [summaries, setSummaries] = useState<Record<string, GitFileDiffSummary>>({});
  const [expandedGitDiffKey, setExpanded] = useState<string | null>(null);
  const pending = useRef(new Set<string>());

  const clearGitFileDiffs = useCallback(() => {
    // 换一份集合，旧请求既不能写回，也不会阻止同路径的新请求。
    pending.current = new Set();
    setSummaries({});
    setExpanded(null);
  }, []);

  const toggleGitFileDiff = useCallback((file: GitStatusFile, mode: GitDiffMode) => {
    const key = gitDiffCacheKey(mode, file.path);
    if (expandedGitDiffKey === key) {
      setExpanded(null);
      return;
    }
    setExpanded(key);
    const reads = pending.current;
    if (summaries[key]?.available || reads.has(key)) return;
    reads.add(key);
    void readDiff(workspacePath, file, mode).then((summary) => {
      reads.delete(key);
      if (pending.current === reads) setSummaries((entries) => ({ ...entries, [key]: summary }));
    });
  }, [expandedGitDiffKey, summaries, workspacePath]);

  return { summaries, expandedGitDiffKey, clearGitFileDiffs, toggleGitFileDiff };
}
