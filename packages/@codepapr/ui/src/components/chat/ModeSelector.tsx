import type { WorkMode } from '../../utils/agentPrompts';
import { getTranslation } from '../../utils/i18n';
import type { Lang } from './utils';

interface ModeSelectorProps {
  mode: WorkMode;
  setMode: (mode: WorkMode) => void;
  isLoading: boolean;
  lang: Lang;
  sessionLock: 'app' | 'coding' | null;
}

export function ModeSelector({ mode, setMode, isLoading, lang, sessionLock }: ModeSelectorProps) {
  const t = getTranslation(lang);
  const locked = sessionLock === 'app';
  const modes: { id: WorkMode; label: string }[] = [
    { id: 'ask', label: t.askMode },
    { id: 'plan', label: t.planMode },
    { id: 'agent', label: t.agentMode },
    { id: 'app', label: t.appMode },
  ];
  const allowed = modes.filter(({ id }) => !sessionLock || (locked ? id === 'app' : id !== 'app'));
  const selected = locked ? 'app' : sessionLock === 'coding' && mode === 'app' ? 'agent' : mode;
  const hint = locked ? t.appModeLockedHint : sessionLock === 'coding' ? t.codingModeLockedHint : undefined;
  const title = hint ?? `${t.currentMode}: ${allowed.find(({ id }) => id === selected)?.label}`;

  return (
    <div className="relative flex shrink-0 items-center" title={title}>
      <select
        data-mode-selector
        aria-label={t.currentMode}
        aria-description={hint}
        title={title}
        disabled={isLoading || locked}
        value={selected}
        onChange={(event) => {
          const choice = allowed.find(({ id }) => id === event.currentTarget.value);
          if (choice && !isLoading && !locked) setMode(choice.id);
        }}
        className="cursor-pointer appearance-none rounded-md bg-transparent py-1 pl-2 pr-6 text-xs font-medium text-fg-soft transition-colors hover:bg-hover hover:text-fg disabled:cursor-default disabled:text-fg-muted"
      >
        {allowed.map(({ id, label }) => (
          <option className="bg-raised text-fg" key={id} value={id}>{label}</option>
        ))}
      </select>
      {locked ? (
        <svg aria-hidden="true" className="pointer-events-none absolute right-2 h-3 w-3 text-fg-muted" fill="currentColor" viewBox="0 0 16 16">
          <path d="M4 6v-2a4 4 0 0 1 8 0v2h1.25A1.75 1.75 0 0 1 15 7.75v5.5A1.75 1.75 0 0 1 13.25 15H2.75A1.75 1.75 0 0 1 1 13.25v-5.5C1 6.784 1.784 6 2.75 6H4zm1.75-2a2.25 2.25 0 0 1 4.5 0v2h-4.5V4zM2.75 7.5a.25.25 0 0 0-.25.25v5.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25H2.75z"/>
        </svg>
      ) : (
        <svg aria-hidden="true" className="pointer-events-none absolute right-2 h-3 w-3 text-fg-muted"
          fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 9l6 6 6-6" />
        </svg>
      )}
    </div>
  );
}
