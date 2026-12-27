import { errorMessage } from '@codepapr/common';
import { useEffect, useMemo, useState } from 'react';
import { WORKTREE_REF } from '../utils/codeReview';
import type { getTranslation } from '../utils/i18n';
import { computeLineDiffStats, MAX_DIFF_INPUT, type LineDiffStats } from '../utils/lineDiffStats';
import { buildGitDiffContentPlan, type GitDiffContentSource, type GitFileSelection } from '../utils/workspaceGitPanel';
import { PREVIEW_MAX_BYTES } from './previewFileCache';
import { readDiffFile } from './readDiffFile';

type Labels = ReturnType<typeof getTranslation>;

function readDiffSource(workspacePath: string, source: GitDiffContentSource, t: Labels) {
  if (source.kind === 'empty') return '';
  const revision = source.kind === 'workspace' ? WORKTREE_REF : source.revision === 'INDEX' ? null : 'HEAD';
  return readDiffFile(workspacePath, source.path, revision, PREVIEW_MAX_BYTES, t);
}

const LOADING = {
  isLoading: true, originalContent: '', modifiedContent: '', error: '', stats: null as LineDiffStats | null,
};

// 大文件统计不占用输入、滚动与 Monaco 渲染所在的主线程。
function startLineStats(before: string, after: string, publish: (stats: LineDiffStats | null) => void) {
  const size = before.length + after.length;
  if (size <= 4096) {
    publish(computeLineDiffStats(before, after));
    return;
  }
  if (size > MAX_DIFF_INPUT) return;
  let worker: Worker | undefined;
  const stop = () => {
    worker?.terminate();
    worker = undefined;
  };
  try {
    worker = new Worker(new URL('./lineDiffStats.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }: MessageEvent<LineDiffStats | null>) => {
      if (worker && data) publish(data);
      stop();
    };
    worker.onerror = worker.onmessageerror = stop;
    worker.postMessage([before, after]);
  } catch {
    stop();
  }
  return stop;
}

export function useGitPreview(
  workspacePath: string,
  selection: GitFileSelection | null,
  version: number,
  t: Labels,
) {
  const [attempt, retry] = useState(0);
  const request = useMemo(
    () => ({ workspacePath, selection, version, t, attempt }),
    [workspacePath, selection, version, t, attempt],
  );
  const [result, setResult] = useState<(typeof LOADING & { request: typeof request }) | null>(null);

  useEffect(() => {
    const { workspacePath, selection, t } = request;
    if (!workspacePath || !selection) {
      setResult(null);
      return;
    }
    let cancelled = false;
    let stopStats: (() => void) | undefined;
    // Strict Mode can replay the mount before the first IPC call is needed.
    void Promise.resolve().then(async () => {
      if (cancelled) return;
      const plan = buildGitDiffContentPlan(selection);
      const [originalContent, modifiedContent] = await Promise.all([
        readDiffSource(workspacePath, plan.original, t),
        readDiffSource(workspacePath, plan.modified, t),
      ]);
      if (cancelled) return;
      const view = { request, originalContent, modifiedContent, isLoading: false, error: '', stats: null };
      setResult(view);
      stopStats = startLineStats(originalContent, modifiedContent, (stats) => setResult({ ...view, stats }));
    }).catch(error => {
      if (!cancelled) setResult({ ...LOADING, request, isLoading: false, error: errorMessage(error) || t.previewDiffIncomplete });
    });
    return () => {
      cancelled = true;
      stopStats?.();
    };
  }, [request]);

  // Keep the existing Monaco view for a refresh of this exact selection only.
  const current = result?.request === request;
  const refreshing = !current && !!result && !result.error && result.request.workspacePath === workspacePath &&
    !!selection && result.request.selection === selection;
  const view = current ? result : refreshing ? { ...result, stats: null } : LOADING;
  return { ...view, refreshing, retry: () => retry(n => n + 1) };
}
