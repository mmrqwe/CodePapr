import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { getTranslation, type Lang } from '../../utils/i18n';

interface Props {
  lang?: Lang;
  changes: ReactNode;
  history: ReactNode;
  branch: ReactNode;
}

const panes = ['changes', 'history', 'branch'] as const;
type Pane = typeof panes[number];

// Each panel keeps its own scroll position while the user checks a commit
// or changes branches. Keyboard focus follows selection within the tab bar.
export function GitTabs(props: Props) {
  const { lang } = props;
  const t = getTranslation(lang);
  const id = useId();
  const [active, setActive] = useState<Pane>('changes');
  const labels = {
    changes: t.workspaceGitChangesTab,
    history: lang === 'en' ? 'History' : lang === 'zh-TW' ? '歷史' : '历史',
    branch: lang === 'en' ? 'Branch' : '分支',
  };

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % panes.length; break;
      case 'ArrowLeft': next = (index + panes.length - 1) % panes.length; break;
      case 'Home': next = 0; break;
      case 'End': next = panes.length - 1; break;
      default: return;
    }
    event.preventDefault();
    setActive(panes[next]!);
    event.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
  }

  return (
    <>
      <div role="tablist" aria-label={t.workspaceGit} className="grid shrink-0 grid-cols-3 border-b border-line">
        {panes.map((pane, index) => (
          <button
            type="button" role="tab" key={pane} id={id + '-tab-' + pane} aria-controls={id + '-' + pane}
            aria-selected={active === pane} tabIndex={active === pane ? 0 : -1}
            onClick={() => setActive(pane)} onKeyDown={event => navigate(event, index)}
            className={`min-w-0 truncate border-b-2 py-1 text-[11px] font-medium hover:bg-raised ${
              active === pane ? 'border-accent text-accent-text' : 'border-transparent text-fg-muted'
            }`}
          >
            {labels[pane]}
          </button>
        ))}
      </div>
      {panes.map(pane => (
        <div
          role="tabpanel" key={pane} id={id + '-' + pane} aria-labelledby={id + '-tab-' + pane}
          hidden={active !== pane} tabIndex={0}
          className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2 scrollbar-thin scrollbar-stable"
        >
          {props[pane]}
        </div>
      ))}
    </>
  );
}
