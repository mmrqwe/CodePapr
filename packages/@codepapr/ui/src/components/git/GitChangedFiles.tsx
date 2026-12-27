import { memo, useMemo } from 'react';
import type { GitDiffSummary, GitStatusFile } from '../../tools/workspaceToolUtils';
import { getTranslation } from '../../utils/i18n';
import {
  buildGitDiffClipboardText, buildGitFileSelection, canOpenGitFileWorkspaceVersion,
  describeGitChange, fileDiffCounts, gitDiffCacheKey, type GitDiffMode,
} from '../../utils/workspaceGitPanel';
import { GitDiffPreview } from '../GitDiffPreview';
import type { WorkspaceGitPanelProps } from '../WorkspaceGitPanel';
import type { useWorkspaceGitDiffs } from '../useWorkspaceGitDiffs';
import type { useWorkspaceGitRefresh } from '../useWorkspaceGitRefresh';

interface Props extends Pick<WorkspaceGitPanelProps, 'lang' | 'selectedPath' | 'onSelectPath' | 'onSelectGitFile'>,
  Pick<ReturnType<typeof useWorkspaceGitRefresh>, 'gitCopyState' | 'setGitCopyState'>,
  Pick<ReturnType<typeof useWorkspaceGitDiffs>, 'summaries' | 'expandedGitDiffKey' | 'toggleGitFileDiff'> {
  files: readonly GitStatusFile[];
  selectedPaths: ReadonlySet<string>;
  busy: boolean;
  onDiscard: (file: GitStatusFile) => void;
  onToggle: (path: string) => void;
}

function gitFileLabel(file: GitStatusFile): string {
  return file.originalPath ? `${file.originalPath} -> ${file.path}` : file.path;
}

function gitFileDisplayName(file: GitStatusFile): string {
  const currentName = file.path.split(/[\\/]/).filter(Boolean).pop() ?? file.path;
  if (!file.originalPath) {
    return currentName;
  }

  const originalName = file.originalPath.split(/[\\/]/).filter(Boolean).pop() ?? file.originalPath;
  return `${originalName} -> ${currentName}`;
}

// Drop only the common prefix of same-name siblings. The expanded view
// and tooltip always contain the full relative path.
function fileDirectories(files: readonly GitStatusFile[]) {
  const common = new Map<string, string[]>();
  const paths = files.map(file => {
    const parts = file.path.split(/[\\/]/);
    const name = parts.pop() ?? '';
    const parent = common.get(name);
    if (parent) {
      let i = 0;
      while (i < parts.length - 1 && i < parent.length && parent[i] === parts[i]) i++;
      parent.length = i;
    } else {
      common.set(name, parts.slice(0, -1));
    }
    return { name, parts };
  });
  return paths.map(({ name, parts }) => {
    const label = parts.slice(common.get(name)?.length ?? 0).join('/');
    return label && label + '/';
  });
}

function statusBadgeClassName(kind: ReturnType<typeof describeGitChange>['kind']): string {
  switch (kind) {
    case 'added':
      return 'border-ok-bg bg-ok-bg text-ok';
    case 'deleted':
      return 'border-danger-bg bg-danger-bg text-danger';
    case 'renamed':
      return 'border-warn-bg bg-warn-bg text-warn';
    case 'untracked':
      return 'border-info-bg bg-info-bg text-info';
    case 'modified':
    default:
      return 'border-accent-soft bg-accent-soft text-accent-text';
  }
}

export const GitChangedFiles = memo(function GitChangedFiles({
  files, lang, selectedPath, onSelectGitFile, onSelectPath, busy, onDiscard, onToggle, selectedPaths,
  summaries, expandedGitDiffKey, toggleGitFileDiff, gitCopyState, setGitCopyState,
}: Props) {
  const t = getTranslation(lang);

  async function copyGitDiff(cacheKey: string, summary: GitDiffSummary): Promise<void> {
    try {
      await navigator.clipboard.writeText(buildGitDiffClipboardText(summary));
      setGitCopyState({ key: cacheKey, success: true });
    } catch {
      setGitCopyState({ key: cacheKey, success: false });
    }

    window.setTimeout(() => {
      setGitCopyState((current) => (current?.key === cacheKey ? null : current));
    }, 1600);
  }

  const directories = useMemo(() => fileDirectories(files), [files]);
  const mode: GitDiffMode = 'unstaged';

  return (
    <div className="space-y-2">
      {files.map((file, index) => {
        const cacheKey = gitDiffCacheKey(mode, file.path);
        const summary = summaries[cacheKey];
        const isExpandedDiff = expandedGitDiffKey === cacheKey;
        const isWorkspaceFileSelected = selectedPath === file.path;
        const fileStatus = describeGitChange(file);
        const diffMetrics = summary && isExpandedDiff ? fileDiffCounts(summary) : null;
        const canOpenWorkspaceFile = canOpenGitFileWorkspaceVersion(file, mode);
        const copyLabel =
          gitCopyState?.key === cacheKey
            ? gitCopyState.success
              ? t.workspaceGitCopyDone
              : t.workspaceGitCopyFailed
            : t.workspaceGitCopyDiff;
        const isChecked = selectedPaths.has(file.path);
        const directory = directories[index];

        return (
          <div
            key={`${cacheKey}:${file.indexStatus}:${file.worktreeStatus}`}
            className="rounded-xl border border-line bg-base"
          >
            <div className="grid grid-cols-[14px_minmax(0,1fr)] items-center gap-1.5 px-2 py-1.5 text-[11px]">
              <input
                type="checkbox"
                checked={isChecked}
                onChange={() => onToggle(file.path)}
                disabled={busy}
                aria-label={t.workspaceGitIncludeInCommit.replace('{{path}}', () => file.path)}
                className="h-3.5 w-3.5 cursor-pointer accent-accent disabled:cursor-not-allowed disabled:opacity-50"
              />
              <button
                type="button"
                onClick={() => toggleGitFileDiff(file, mode)}
                aria-expanded={isExpandedDiff}
                aria-current={isWorkspaceFileSelected ? 'true' : undefined}
                className={`relative grid min-w-0 grid-cols-[20px_minmax(0,1fr)_10px] items-center gap-x-1.5 rounded text-left hover:bg-raised ${
                  isExpandedDiff || isWorkspaceFileSelected ? 'text-accent-text' : 'text-fg'
                }`}
                title={gitFileLabel(file)}
              >
                <span className="rounded border border-line px-1 py-0.5 text-center font-mono text-[9px] text-fg-muted">
                  {fileStatus.code}
                </span>
                <span className="truncate">{gitFileDisplayName(file)}</span>
                <span aria-hidden className="text-[10px] text-fg-muted">{isExpandedDiff ? '▾' : '▸'}</span>
                {directory && <span className="col-span-3 truncate text-[10px] text-fg-muted">{directory}</span>}
                <span className="sr-only">{isExpandedDiff ? t.workspaceGitCollapseDiff : t.workspaceGitExpandDiff}</span>
              </button>
            </div>

            {isExpandedDiff && (
              <div className="space-y-2 border-t border-line px-2.5 py-2">
                <div className="font-mono text-[10px] text-fg-soft [overflow-wrap:anywhere]">{gitFileLabel(file)}</div>
                {!summary && (
                  <div className="text-xs text-fg-muted">{t.workspaceGitFileDiffLoading}</div>
                )}

                {summary && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-[10px]">
                      <span className={`rounded-full border px-2 py-0.5 font-semibold ${statusBadgeClassName(fileStatus.kind)}`}>
                        {(() => {
                          switch (fileStatus.kind) {
                            case 'added':
                              return t.workspaceGitStatusAdded;
                            case 'deleted':
                              return t.workspaceGitStatusDeleted;
                            case 'renamed':
                              return t.workspaceGitStatusRenamed;
                            case 'untracked':
                              return t.workspaceGitStatusUntracked;
                            case 'modified':
                            default:
                              return t.workspaceGitStatusModified;
                          }
                        })()}
                      </span>
                      {diffMetrics ? <>
                        <span className="rounded-full border border-ok-bg px-2 py-0.5 text-ok">
                          +{diffMetrics.additions}
                        </span>
                        <span className="rounded-full border border-danger-bg px-2 py-0.5 text-danger">
                          -{diffMetrics.deletions}
                        </span>
                        {diffMetrics.hunks !== undefined && (
                          <span className="rounded-full border border-info-bg px-2 py-0.5 text-info">
                            {diffMetrics.hunks} {t.workspaceGitHunks}
                          </span>
                        )}
                      </> : <span className="text-warn">{t.workspaceGitStatsUnavailable}</span>}
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {onSelectGitFile && (
                        <button
                          type="button"
                          onClick={() => onSelectGitFile(buildGitFileSelection(file, mode))}
                          className="rounded-md border border-accent-soft px-2 py-1 text-[10px] text-accent-text transition-colors hover:border-accent hover:bg-accent-soft"
                        >
                          {t.workspaceGitDiffInEditor}
                        </button>
                      )}
                      {canOpenWorkspaceFile && onSelectPath && (
                        <button
                          type="button"
                          onClick={() => {
                            onSelectGitFile?.(null);
                            onSelectPath(file.path);
                          }}
                          className="rounded-md border border-line px-2 py-1 text-[10px] text-fg-muted transition-colors hover:border-accent-soft hover:text-fg"
                        >
                          {t.workspaceGitOpenFile}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void copyGitDiff(cacheKey, summary)}
                        disabled={!summary.available || (!summary.stat && !summary.diff)}
                        className="rounded-md border border-line px-2 py-1 text-[10px] text-fg-muted transition-colors hover:border-accent-soft hover:text-fg"
                      >
                        {copyLabel}
                      </button>
                      <button
                        type="button"
                        onClick={() => onDiscard(file)}
                        disabled={busy}
                        className="rounded-md border border-danger-bg px-2 py-1 text-[10px] text-danger transition-colors hover:border-danger hover:bg-danger-bg disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {t.workspaceGitDiscardFile}
                      </button>
                    </div>

                    {summary.stat && (
                      <pre className="overflow-x-auto rounded-lg bg-base px-2 py-2 font-mono text-[10px] leading-5 text-fg-muted">
                        {summary.stat}
                      </pre>
                    )}

                    {summary.truncated && (
                      <div className="text-[10px] text-warn">{t.workspaceGitDiffTruncated}</div>
                    )}

                    {summary.diff ? (
                      <GitDiffPreview diff={summary.diff} />
                    ) : (
                      <div className="text-xs text-fg-muted">
                        {summary.message || (summary.available ? t.workspaceGitFileDiffEmpty : t.workspaceGitFileDiffUnavailable)}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});
