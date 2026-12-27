import { useRef, useState } from 'react';
import type { DirectoryPage } from '../../hooks/workspaceTreeListing';
import type { getTranslation } from '../../utils/i18n';

interface Props {
  pages: DirectoryPage[];
  rootName: string;
  turnPage: (page: DirectoryPage, direction: 'before' | 'after') => Promise<void>;
  t: ReturnType<typeof getTranslation>;
}

export function FileTreePages({ pages, rootName, turnPage, t }: Props) {
  const [busy, setBusy] = useState<string>();
  const turning = useRef(false);
  if (!pages.length) return null;
  const button = (page: DirectoryPage, direction: 'before' | 'after', label: string) => {
    const unavailable = busy !== undefined || (direction === 'before' ? !page.start : page.end >= page.total);
    return (
      <button type="button" aria-disabled={unavailable} aria-label={`${label} · ${page.path || rootName}`}
        className="rounded px-1.5 py-1 text-fg-soft hover:bg-raised aria-disabled:opacity-40"
        onClick={() => {
          if (unavailable || turning.current) return;
          turning.current = true;
          setBusy(page.path);
          void turnPage(page, direction).finally(() => {
            turning.current = false;
            setBusy(undefined);
          });
        }}>
        {label}
      </button>
    );
  };
  return (
    <div className="max-h-[35%] shrink-0 overflow-y-auto border-b border-line px-3 py-2 text-[11px] text-fg-muted">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span>{t.fileTreePageHint}</span>
        <button type="button" className="rounded text-accent hover:underline"
          onClick={() => window.dispatchEvent(new Event('codepapr:find-project-file'))}>
          {t.fileTreeFind}
        </button>
      </div>
      {pages.map(page => (
        <div key={page.path} className="mt-1" aria-busy={busy === page.path}>
          <div aria-live="polite" className="flex items-center justify-between gap-2">
            <span className="truncate" title={page.path || rootName}>{page.path || rootName}</span>
            <span className="shrink-0 tabular-nums">{page.start + 1}–{page.end} / {page.total}</span>
          </div>
          <div className="flex flex-wrap justify-between">
            {button(page, 'before', t.fileTreePrevious)}
            {button(page, 'after', t.fileTreeNext)}
          </div>
        </div>
      ))}
    </div>
  );
}
