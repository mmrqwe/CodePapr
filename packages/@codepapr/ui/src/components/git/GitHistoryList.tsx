import { memo, useState } from 'react';
import type { GitHistoryEntry } from '@codepapr/common';
import { getTranslation, type Lang } from '../../utils/i18n';
import { formatCheckpointSubject } from '../../utils/workspaceGitPanel';
import type { WorkspaceGitPanelProps } from '../WorkspaceGitPanel';
import { CommitRow } from './CommitRow';
import { GitReadError } from './GitReadError';

interface Props {
  workspacePath: string;
  lang?: Lang;
  historyEntries: GitHistoryEntry[];
  isLoading: boolean;
  error: string;
  historyLimit: number;
  setHistoryLimit: React.Dispatch<React.SetStateAction<number>>;
  setRetry: React.Dispatch<React.SetStateAction<number>>;
  selectedHistoryHash: string | null;
  onSelect: (sha: string | null) => void;
  onRestore: (entry: GitHistoryEntry) => void;
  busy: boolean;
  onOpenCommitReview: WorkspaceGitPanelProps['onOpenCommitReview'];
}

export const GitHistoryList = memo(function GitHistoryList({
  workspacePath, lang, historyEntries, isLoading, error, setRetry, historyLimit,
  setHistoryLimit, selectedHistoryHash, onSelect, onOpenCommitReview, onRestore, busy,
}: Props) {
  const t = getTranslation(lang);
  const [historyFilter, setHistoryFilter] = useState<'all' | 'user' | 'checkpoint'>('all');
  if (error) return <GitReadError message={error} lang={lang} retry={() => setRetry(n => n + 1)} />;
  const filteredHistoryEntries = historyEntries.filter((entry) => {
    if (historyFilter === 'all') return true;
    const info = formatCheckpointSubject(entry.subject);
    if (historyFilter === 'user') return info.kind === 'user';
    if (historyFilter === 'checkpoint') {
      return info.kind === 'checkpoint' || info.kind === 'legacy-checkpoint';
    }
    return true;
  });
  return (
    <>
      {historyEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-[10px]">
          {([
            { key: 'all', label: t.workspaceGitFilterAll || (lang === 'en' ? 'All' : '全部') },
            { key: 'user', label: t.workspaceGitFilterManual || (lang === 'en' ? 'Manual' : '手动提交') },
            { key: 'checkpoint', label: t.workspaceGitFilterAuto || (lang === 'en' ? 'Auto' : '自动快照') },
          ] as const).map((opt) => {
            const isActive = historyFilter === opt.key;
            return (
              <button
                key={opt.key}
                type="button" aria-pressed={isActive}
                onClick={() => setHistoryFilter(opt.key)}
                className={`rounded-md border px-2 py-0.5 transition-colors ${
                  isActive
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:border-line-strong hover:text-fg'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
          <span className="ml-auto text-fg-muted">
            {filteredHistoryEntries.length} / {historyEntries.length}
          </span>
        </div>
      )}
      {isLoading && <div role="status" className="text-[11px] text-fg-muted">{t.workspaceGitHistoryLoading}</div>}
      {!isLoading && filteredHistoryEntries.length === 0 && (
        <div className="text-[11px] text-fg-muted">{t.workspaceGitHistoryEmpty}</div>
      )}
      <div className="space-y-2">
        {filteredHistoryEntries.map(entry => (
          <CommitRow
            key={entry.hash} workspacePath={workspacePath} entry={entry} lang={lang}
            isSelected={entry.hash === selectedHistoryHash} onSelect={onSelect}
            onOpenCommitReview={onOpenCommitReview} onRestore={onRestore} busy={busy}
          />
        ))}
      </div>
      {historyEntries.length >= historyLimit && historyLimit < 100 && (
        <button
          type="button"
          onClick={() => setHistoryLimit((n) => Math.min(n + 20, 100))}
          disabled={isLoading}
          className="w-full rounded-md border border-line py-1 text-[10px] text-fg-muted transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t.workspaceGitLoadMore || (lang === 'en' ? 'Load more' : '加载更多')}
        </button>
      )}
    </>
  );
});
