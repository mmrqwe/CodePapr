import { useState } from 'react';
import { LICENSE_GROUPS } from '../utils/licenses';
import type { Lang } from '../utils/i18n';
import { useSettingsDialog } from './settings/useSettingsDialog';

export function LicenseModal({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  const { titleId, dialogProps } = useSettingsDialog(onClose);
  const [activeGroup, setActiveGroup] = useState(0);
  const [activeEntry, setActiveEntry] = useState(0);

  const group = LICENSE_GROUPS[activeGroup];
  const entry = group?.entries[activeEntry];

  const title = lang === 'en' ? 'Third-Party Licenses' : lang === 'zh-TW' ? '第三方授權' : '第三方许可';

  return (
    <div {...dialogProps} className="fixed inset-0 z-[60] flex items-center justify-center bg-overlay backdrop-blur-sm" onClick={onClose}>
      <div
        className="flex max-h-[88vh] w-[min(96vw,900px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-6 py-4">
          <h2 id={titleId} className="text-lg font-semibold text-fg">{title}</h2>
          <button onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm text-fg-muted transition-colors hover:bg-control hover:text-fg">
            {lang === 'en' ? 'Close' : lang === 'zh-TW' ? '關閉' : '关闭'}
          </button>
        </div>

        <div className="flex border-b border-line">
          {LICENSE_GROUPS.map((g, i) => (
            <button
              key={g.label}
              aria-pressed={i === activeGroup}
              onClick={() => { setActiveGroup(i); setActiveEntry(0); }}
              className={`px-4 py-2.5 text-xs font-medium transition-colors ${
                i === activeGroup
                  ? 'border-b-2 border-accent text-accent-text'
                  : 'text-fg-muted hover:text-fg-soft'
              }`}
            >
              {g.label}
            </button>
          ))}
        </div>

        <div className="flex flex-1 overflow-hidden">
          <div key={activeGroup} className="w-56 flex-shrink-0 overflow-y-auto border-r border-line bg-base py-2">
            {group?.entries.map((e, i) => (
              <button
                key={e.name}
                aria-pressed={i === activeEntry}
                title={e.name}
                onClick={() => setActiveEntry(i)}
                className={`block w-full truncate px-4 py-2 text-left text-xs transition-colors ${
                  i === activeEntry
                    ? 'bg-accent-soft text-accent-text'
                    : 'text-fg-muted hover:bg-control hover:text-fg'
                }`}
              >
                <div className="font-medium">{e.name}</div>
                <div className="text-[10px] text-fg-muted">{e.license}</div>
              </button>
            ))}
          </div>

          <div key={entry?.name} role="region" tabIndex={0} aria-label={entry?.name}
            className="min-w-0 flex-1 select-text overflow-y-auto p-5 [overflow-wrap:anywhere]">
            {entry && (
              <div>
                <h3 className="mb-1 text-sm font-semibold text-fg">{entry.name}</h3>
                <p className="mb-4 text-xs text-fg-muted">{entry.license}</p>
                <pre className="whitespace-pre-wrap text-[11px] leading-relaxed text-fg-muted font-mono">{entry.text}</pre>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
