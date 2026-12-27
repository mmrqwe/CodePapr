import { memo, useMemo, useState } from 'react';
import type { GitHistoryEntry } from '@codepapr/common';
import { getTranslation, type Lang } from '../../utils/i18n';
import { snapshotChangedFiles, type CommitChangedFiles } from '../../utils/snapshot';
import { formatCheckpointSubject, type CommitKind } from '../../utils/workspaceGitPanel';
import type { WorkspaceGitPanelProps } from '../WorkspaceGitPanel';
import { CommitFiles } from './CommitFiles';
import { GitReadError } from './GitReadError';

function formatLocalTime(isoString: string): string {
  const d = new Date(isoString);
  if (!Number.isFinite(d.valueOf())) return '—';
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function commitKindBadgeStyle(kind: CommitKind): string {
  switch (kind) {
    case 'user':
      return 'border-ok-bg text-ok';
    case 'baseline':
      return 'border-slate-600 text-fg-muted';
    case 'legacy-checkpoint':
      return 'border-warn-bg text-warn';
    case 'checkpoint':
    default:
      return 'border-line text-fg-muted';
  }
}

function commitKindIcon(kind: CommitKind): string {
  switch (kind) {
    case 'user':
      return '✓';
    case 'baseline':
      return '⊙';
    case 'legacy-checkpoint':
      return '⚠';
    case 'checkpoint':
    default:
      return '🕓';
  }
}

interface Props {
  entry: GitHistoryEntry;
  workspacePath: string;
  lang?: Lang;
  isSelected: boolean;
  onSelect: (sha: string | null) => void;
  onRestore: (entry: GitHistoryEntry) => void;
  busy: boolean;
  onOpenCommitReview: WorkspaceGitPanelProps['onOpenCommitReview'];
}

// The parent keys each row by its immutable SHA, scoped to the current workspace.
// A late response cannot replace another commit's diff or repopulate a global cache.
export const CommitRow = memo(function CommitRow({
  entry, workspacePath, lang, isSelected, onSelect, onOpenCommitReview, onRestore, busy,
}: Props) {
  const t = getTranslation(lang);
  const [isExpanded, setExpanded] = useState(false);
  const [cachedFiles, setFiles] = useState<CommitChangedFiles>();
  const [isFilesLoading, setLoading] = useState(false);
  const [filesError, setError] = useState('');
  const secondaryRefs = entry.refNames.filter(
    (value) => value !== 'HEAD' && !value.startsWith('HEAD -> ')
  );
  const subjectInfo = formatCheckpointSubject(entry.subject);
  const { partialStats, noStats } = useMemo(() => ({
    partialStats: cachedFiles?.files.some(file => file.lineStatsUnavailable),
    noStats: !!cachedFiles?.files.length && cachedFiles.files.every(file => file.lineStatsUnavailable),
  }), [cachedFiles]);
  const baseline = subjectInfo.kind === 'baseline';
  const isAuto = subjectInfo.kind !== 'user';
  const isRootCommit = cachedFiles && !cachedFiles.parentSha;
  const titleTone =
    subjectInfo.kind === 'user'
      ? 'text-fg font-semibold'
      : subjectInfo.kind === 'baseline'
      ? 'text-fg-muted italic'
      : subjectInfo.kind === 'legacy-checkpoint'
      ? 'text-warn'
      : 'text-fg-soft';

  async function loadFiles() {
    if (cachedFiles || isFilesLoading) return;
    setLoading(true);
    setError('');
    try {
      const result = await snapshotChangedFiles(workspacePath, entry.hash);
      if (!result || !Array.isArray(result.files)) throw new Error(t.workspaceGitUnavailable);
      setFiles(result);
    } catch (error) {
      setError((error instanceof Error ? error.message : String(error)) || t.workspaceGitUnavailable);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className={`rounded-xl border transition-colors [overflow-wrap:anywhere] ${
        isSelected
          ? 'border-accent-soft bg-accent-soft'
          : 'border-line bg-base'
      }`}
    >
      <button
        type="button" aria-expanded={isExpanded}
        onClick={() => {
          setExpanded(!isExpanded);
          if (!isExpanded) void loadFiles();
        }}
        className="block w-full min-w-0 rounded-lg px-2 pt-2 text-left hover:bg-raised"
      >
        <span className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-[10px] text-fg-muted">
          <span className="rounded-full border border-line px-2 py-0.5 font-mono text-[9px] text-fg-muted">
            {entry.shortHash}
          </span>
          <span aria-hidden className="text-[10px]">
            {commitKindIcon(subjectInfo.kind)}
          </span>
          {isAuto && (
            <span
              className={`rounded-full border px-2 py-0.5 text-[9px] ${commitKindBadgeStyle(subjectInfo.kind)}`}
            >
              {subjectInfo.kind === 'baseline'
                ? 'baseline'
                : subjectInfo.kind === 'legacy-checkpoint'
                ? 'legacy'
                : 'auto'}
            </span>
          )}
          {entry.isHead && (
            <span className="rounded-full border border-ok-bg px-2 py-0.5 text-ok">
              {t.workspaceGitHistoryHeadLabel}
            </span>
          )}
          {secondaryRefs.slice(0, 1).map((refName) => (
            <span
              key={refName}
              title={refName}
              className="max-w-full truncate rounded-full border border-line px-2 py-0.5 text-fg-muted"
            >
              {refName}
            </span>
          ))}
          <span aria-hidden className="ml-auto text-[10px] text-fg-muted">
            {isExpanded ? '▾' : '▸'}
          </span>
        </span>
        <span
          className={`mt-1 block truncate text-[11px] ${titleTone}`}
          title={entry.subject}
        >
          {subjectInfo.kind === 'baseline'
            ? t.workspaceGitEmptyBaseline
            : subjectInfo.display}
        </span>
      </button>
      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 px-2 pb-2 text-[10px] text-fg-muted">
        <span className="max-w-full truncate" title={entry.authorName}>{entry.authorName}</span>
        <time dateTime={entry.committedAt}>{formatLocalTime(entry.committedAt)}</time>
        {cachedFiles && (
          <>
            <span aria-hidden>·</span>
            <span>
              {cachedFiles.files.length} {t.workspaceGitFilesUnit}
            </span>
            {!noStats && <>
              <span className="text-ok">+{cachedFiles.totalAdditions}</span>
              <span className="text-danger">−{cachedFiles.totalDeletions}</span>
            </>}
            {partialStats && <span className="text-warn">
              {noStats ? t.workspaceGitStatsUnavailable : t.workspaceGitStatsPartial}
            </span>}
          </>
        )}
        <button
          type="button" aria-pressed={isSelected} disabled={baseline}
          onClick={() => onSelect(isSelected ? null : entry.hash)}
          title={baseline ? t.workspaceGitEmptyBaselineTip : undefined}
          className={`ml-auto rounded-md border px-2 py-0.5 text-[10px] transition-colors ${
            baseline
              ? 'cursor-not-allowed border-line text-fg-muted opacity-50'
              : isSelected
              ? 'border-warn-bg bg-warn-bg text-warn'
              : 'border-line text-fg-muted hover:border-warn-bg hover:text-fg'
          }`}
        >
          {isSelected ? t.workspaceGitResetTargetActive : t.workspaceGitResetTargetSet}
        </button>
        {isSelected && !baseline && (
          <button
            type="button" disabled={busy} onClick={() => onRestore(entry)}
            className="w-full rounded-md border border-warn-bg py-1 text-[11px] text-warn transition-colors hover:border-warn hover:bg-warn-bg disabled:opacity-50"
          >
            {t.workspaceGitResetAction}
          </button>
        )}
      </div>
      {isExpanded && (
        <div className="border-t border-line px-3 py-2">
          {onOpenCommitReview && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onOpenCommitReview({
                    baseRef: entry.hash,
                    headRef: 'WORKTREE',
                  });
                }}
                title={
                  t.workspaceGitCompareCurrentTip ||
                  (lang === 'en'
                    ? 'Compare this commit against your current working tree.'
                    : '对比该提交与你当前工作区的差异。')
                }
                className="rounded-md border border-accent-soft px-2 py-1 text-[10px] text-accent-text transition-colors hover:border-accent hover:bg-accent-soft"
              >
                {t.workspaceGitCompareWithCurrent}
              </button>
              <button
                type="button"
                disabled={!cachedFiles?.parentSha}
                onClick={() => {
                  onOpenCommitReview({
                    baseRef: `${entry.hash}~1`,
                    headRef: entry.hash,
                  });
                }}
                title={
                  isRootCommit
                    ? t.workspaceGitRootCommitTip ||
                      (lang === 'en' ? 'This is the initial commit; no parent to compare.' : '这是初始提交，没有父提交可对比。')
                    : t.workspaceGitCompareParentTip ||
                      (lang === 'en'
                        ? 'Compare this commit against its parent commit.'
                        : '对比该提交与它的上一次提交。')
                }
                className="rounded-md border border-line px-2 py-1 text-[10px] text-fg-soft transition-colors hover:border-accent-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-line disabled:hover:text-fg-soft"
              >
                {t.workspaceGitCompareWithParent}
              </button>
            </div>
          )}
          {isFilesLoading && <div className="text-[10px] text-fg-muted">{t.workspaceGitCommitFilesLoading}</div>}
          {filesError && <GitReadError lang={lang} message={filesError} retry={() => void loadFiles()} />}
          {cachedFiles && <CommitFiles files={cachedFiles.files} lang={lang} />}
        </div>
      )}
    </div>
  );
});
