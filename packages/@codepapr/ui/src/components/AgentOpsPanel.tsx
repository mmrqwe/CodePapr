import { useAgentStore } from '../store/agentStore';
import { useCharactersStore } from '../store/charactersStore';
import { useThemeStore } from '../store/themeStore';
import { getTranslation } from '../utils/i18n';
import { ConversationSearch } from './ConversationSearch';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';

interface AgentOpsPanelProps {
  onOpenSettings: () => void;
  onOpenCharacters: () => void;
  onOpenStats: () => void;
  onOpenAbout: () => void;
  onNavigateToFile: (location: PreviewLocation) => void;
}

export function AgentOpsPanel({
  onOpenSettings, onOpenCharacters, onOpenStats,
  onOpenAbout, onNavigateToFile,
}: AgentOpsPanelProps) {
  const lang = useAgentStore((state) => state.settings.lang);
  const showCharacters = useAgentStore((state) => state.settings.experimentalCharacters);
  const isLoading = useAgentStore((state) => state.isLoading);
  const mode = useThemeStore((state) => state.mode);
  const t = getTranslation(lang);
  const activity = isLoading ? t.agentRunning : t.agentIdle;
  const activeCharacterId = useCharactersStore((state) => state.activeCharacterId);
  const activeCharacter = useCharactersStore((state) =>
    state.characters.find((c) => c.id === state.activeCharacterId) ?? null
  );

  const buttonClass = 'shrink-0 rounded-lg border border-line px-2 py-2 text-xs font-medium text-fg-soft transition-colors hover:border-accent hover:text-fg';
  const characterButtonClass = activeCharacterId
    ? 'min-w-0 rounded-lg border border-ok-bg bg-ok-bg px-2 py-2 text-xs font-medium text-ok transition-colors hover:bg-ok-bg'
    : buttonClass;

  return (
    <div className="workbench-header agent-ops flex shrink-0 items-center border-b border-line px-1.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => useThemeStore.getState().toggleMode()}
          title={`${t.themeToggleTip} · ${t.modelSettings} → ${t.settingsAppearanceTab}`}
          aria-label={t.themeToggleTip}
          className={buttonClass}
        >
          {mode === 'dark' ? '\u2600\uFE0F' : '\uD83C\uDF19'}
        </button>
        <button type="button" onClick={onOpenSettings} title={t.settingsTip} className={buttonClass}>
          <span>{t.modelSettings}</span>
        </button>
        {showCharacters && (
        <button type="button" onClick={onOpenCharacters} title={t.charactersTip} className={characterButtonClass}>
          <span className="flex items-center gap-1.5">
            <span className="shrink-0">{t.characters}</span>
            {activeCharacter && <span className="max-w-[120px] truncate text-[10px] font-semibold opacity-80">· {activeCharacter.name}</span>}
          </span>
        </button>
        )}
        <button type="button" onClick={onOpenStats} title={t.statsButtonTip} className={buttonClass}>
          {t.projectStats}
        </button>
        <div role="status" className="agent-activity flex shrink-0 items-center gap-1.5 rounded-lg border border-line px-2 py-2" title={activity}>
          <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 rounded-full ${isLoading ? 'animate-pulse bg-warn' : 'bg-ok'}`} />
          <span className="text-xs font-medium text-fg-muted">{activity}</span>
        </div>
        <ConversationSearch onNavigateToFile={onNavigateToFile} />
        <button type="button" onClick={onOpenAbout} title={t.aboutApp} aria-label={t.aboutApp} className={buttonClass}>{'ⓘ'}</button>
      </div>
    </div>
  );
}
