import { getTranslation, type Lang } from '../../utils/i18n';

interface Props {
  lang?: Lang;
  count: number;
  branch?: string;
  expanded: boolean;
  disabled: boolean;
  onToggle: () => void;
  onRefresh?: () => void;
}

export function GitPanelHeader({ lang, count, branch, expanded, disabled, onToggle, onRefresh }: Props) {
  const t = getTranslation(lang);
  return (
    <div className="flex shrink-0 items-center gap-1 px-1.5 py-0.5">
      <button
        type="button" onClick={onToggle}
        aria-expanded={expanded} aria-label={t.workspaceGit}
        title={[t.workspaceGit, branch, expanded ? t.collapse : t.expand].filter(Boolean).join(' · ')}
        className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded px-1 text-left hover:bg-raised"
      >
        <span aria-hidden className="text-[10px] text-fg-muted">{expanded ? '▾' : '▸'}</span>
        <span className="shrink-0 whitespace-nowrap text-xs font-semibold text-fg-soft">{t.workspaceGit}</span>
        <span className="shrink-0 rounded-full bg-raised px-1.5 text-[10px] tabular-nums text-fg-muted">
          {count}
        </span>
        {branch && <span title={branch} className="min-w-0 truncate text-[11px] text-ok">{branch}</span>}
      </button>
      {expanded && onRefresh && (
        <button
          type="button" onClick={onRefresh} disabled={disabled} title={t.workspaceInsightsRefresh}
          className="relative flex size-7 shrink-0 items-center justify-center rounded text-fg-muted hover:bg-raised hover:text-fg disabled:opacity-50"
        >
          <span className="sr-only">{t.workspaceInsightsRefresh}</span>
          <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6" />
          </svg>
        </button>
      )}
    </div>
  );
}
