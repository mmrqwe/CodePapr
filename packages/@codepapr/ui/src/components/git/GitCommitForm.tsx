import { getTranslation, type Lang } from '../../utils/i18n';
import type { useGitSelection } from './useGitSelection';

interface Props {
  lang?: Lang;
  selection: ReturnType<typeof useGitSelection>;
  activeAction: string | null;
  isLoading: boolean;
  message: string;
  onChange: (value: string) => void;
  onCommit: () => void;
}

export function GitCommitForm({ lang, selection, activeAction, isLoading, message, onChange, onCommit }: Props) {
  const t = getTranslation(lang);
  const selectedCount = selection.selected.length;
  const hint = lang === 'en' ? 'Describe your changes' : lang === 'zh-TW' ? '輸入提交說明' : '输入提交说明';
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-fg-muted">
        <span>{t.workspaceGitSelectedCount
          .replace('{{count}}', String(selectedCount))
          .replace('{{total}}', String(selection.visible.length))}</span>
        <button
          type="button" onClick={selection.toggleAll} disabled={activeAction !== null}
          className="rounded px-0.5 py-0.5 text-accent-text hover:underline disabled:opacity-50"
        >
          {selection.allSelected ? t.workspaceGitDeselectAll : t.workspaceGitSelectAll}
        </button>
      </div>
      <label className="sr-only" htmlFor="workspace-git-commit-message">{t.workspaceGitCommit}</label>
      <textarea
        id="workspace-git-commit-message" value={message}
        onChange={event => {
          selection.pinSelection();
          onChange(event.currentTarget.value);
        }}
        placeholder={hint} title={t.workspaceGitCommitPlaceholder} rows={2}
        className="block w-full rounded-md border border-line bg-base px-2 py-1 text-xs text-fg placeholder:text-fg-muted focus:border-accent-soft"
      />
      <button
        type="button" onClick={onCommit}
        disabled={activeAction !== null || isLoading || selectedCount === 0 || !message.trim()}
        className="w-full rounded-md border border-accent-soft bg-accent-soft px-1 py-1 text-[11px] font-medium text-accent-text hover:border-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        {activeAction === 'commit'
          ? t.workspaceGitCommitRunning
          : `${t.workspaceGitCommitSelectedAction} (${selectedCount})`}
      </button>
      {selection.hidden > 0 && (
        <p className="text-[10px] leading-relaxed text-warn">
          {t.workspaceGitHiddenFilesWarning.replace('{{count}}', String(selection.hidden))}
        </p>
      )}
    </div>
  );
}
