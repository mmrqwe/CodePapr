import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getSettingsError, useAgentStore } from '../store/agentStore';
import { getTranslation, normalizeLang } from '../utils/i18n';
import { useSettingsForm } from '../hooks/useSettingsForm';
import { useUnsavedDraft } from '../hooks/useUnsavedDraft';
import { SettingsTabReset } from './settings/SettingsReset';
import { SettingsGeneralTab } from './settings/SettingsGeneralTab';
import { SettingsAppearanceTab } from './settings/SettingsAppearanceTab';
import { emptyThemeImport } from './settings/ThemeImportFields';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import { SettingsLlmTab } from './settings/SettingsLlmTab';
import { SettingsSearchTab } from './settings/SettingsSearchTab';
import { SettingsMentorTab } from './settings/SettingsMentorTab';
import { SettingsAdvancedTab } from './settings/SettingsAdvancedTab';
import { SettingsLspTab } from './settings/SettingsLspTab';
import { SettingsKnowledgeGraph } from './settings/SettingsKnowledgeGraph';
import { IS_LITE } from '../buildFlavor';
import { SettingsAppTab } from './settings/SettingsAppTab';
import { McpSettingsPanel } from './McpSettingsModal';
import { McpMarketModal } from './McpMarketModal';
import { AppMarketModal } from './AppMarketModal';
import { useThemeStore } from '../store/themeStore';
import type { SettingsTab } from './settings/types';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { SettingsConflict } from './settings/SettingsConflict';
import { SettingsRetryButton } from './settings/SettingsRetryButton';

function tabButtonClass(active: boolean): string {
  return `min-w-0 rounded-xl border px-1 py-3 text-center transition-colors max-lg:flex-auto [@media(max-height:540px)]:py-2 ${
    active
      ? 'border-accent-soft bg-accent-soft text-fg shadow-[0_0_14px_rgba(99,102,241,0.12)]'
      : 'border-line text-fg-muted hover:border-line-strong hover:bg-raised hover:text-fg'
  }`;
}

export function SettingsModal({ initialTab = 'general' }: { initialTab?: SettingsTab } = {}) {
  const status = useAgentStore((state) => !state.settingsLoaded ? 'loading' : state._settingsPersistable ? 'ready' : 'readonly');
  // Replace the read-only defaults with the recovered baseline before allowing edits.
  return status === 'loading' ? null : <SettingsModalForm key={status} initialTab={initialTab} />;
}

function SettingsModalForm({ initialTab }: { initialTab: SettingsTab }) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const form = useSettingsForm(activeTab === 'app');
  // The tab panel remounts on navigation. Keep unimported text in this window only.
  const [themeImport, setThemeImport] = useState(emptyThemeImport);
  const [discardImport, setDiscardImport] = useState(false);
  const pendingImport = !!(themeImport.name.trim() || themeImport.json.trim());
  const hasChanges = () => pendingImport || form.hasChanges();
  useUnsavedDraft(hasChanges);
  const { local, update, app, close, save, saving, saveError, persistable } = form;
  const locked = !persistable || saving || !!form.conflicts?.length;
  const currentLang = normalizeLang(local.lang);
  const t = getTranslation(currentLang);
  const settingsError = getSettingsError(local);
  const [showMcpMarket, setShowMcpMarket] = useState(false);
  const [showAppMarket, setShowAppMarket] = useState(false);
  const { titleId, dialogProps } = useSettingsDialog(close);
  const submit = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    // A disabled submit button loses focus in WebView2. Restore keyboard access
    // to the next available action without interrupting another focused control.
    if (saving || document.activeElement !== document.body) return;
    const merge = dialogProps.ref.current?.querySelector<HTMLButtonElement>('[data-settings-conflict] button');
    (merge ?? submit.current)?.focus();
  }, [saving, saveError, form.conflicted, form.conflicts, dialogProps.ref]);

  useEffect(() => {
    if (!persistable) return;
    useThemeStore.getState().applyFromSettings({
      lightTheme: local.lightTheme,
      darkTheme: local.darkTheme,
      followSystem: local.followSystem,
      themeMode: local.themeMode,
      accent: local.accent,
      customThemes: local.customThemes,
    });
  }, [persistable, local.lightTheme, local.darkTheme, local.followSystem, local.themeMode, local.accent, local.customThemes]);

  const tabs: Array<{ id: SettingsTab; label: string; tip: string }> = [
    { id: 'general', label: t.settingsGeneralTab, tip: t.settingsGeneralTabTip },
    { id: 'appearance', label: t.settingsAppearanceTab, tip: t.settingsAppearanceTabTip },
    { id: 'llm', label: t.settingsLlmTab, tip: t.settingsLlmTabTip },
    { id: 'search', label: t.settingsSearchTab, tip: t.settingsSearchTabTip },
    { id: 'mcp', label: t.settingsMcpTab, tip: t.settingsMcpTabTip },
    { id: 'mentor', label: t.settingsMentorTab, tip: t.settingsMentorTabTip },
    IS_LITE
      ? { id: 'lsp', label: t.workspaceProjectGraphKnowledgeGraph, tip: t.workspaceProjectGraphKnowledgeGraphTip }
      : { id: 'lsp', label: t.settingsLspTab, tip: t.settingsLspTabTip },
    { id: 'advanced', label: t.settingsAdvancedTab, tip: t.settingsAdvancedTabTip },
    { id: 'app', label: t.settingsAppTab, tip: t.settingsAppTabTip },
  ];

  const tabProps = { local, update, t, currentLang };

  return (
    <div className="fixed inset-0 z-50 flex select-none items-center justify-center bg-overlay backdrop-blur-sm animate-fade-in">
      <div
        {...dialogProps}
        aria-busy={saving}
        className="flex max-h-[94vh] h-[94vh] w-[min(96vw,1480px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl"
      >
        <div className="flex items-start justify-between border-b border-line px-7 py-5 [@media(max-height:540px)]:py-2">
          <div>
            <h2 id={titleId} className="text-lg font-semibold text-fg">{t.modelSettings}</h2>
          </div>
          <button
            onClick={close}
            disabled={saving}
            aria-label={t.cancel}
            title={t.cancel}
            className="text-2xl leading-none text-fg-muted hover:text-fg-soft"
          >
            ×
          </button>
        </div>

        <div className="border-b border-line bg-base px-5 py-3 max-lg:px-3 [@media(max-height:540px)]:py-1.5">
          <div className="grid grid-cols-9 gap-1 max-lg:flex xl:gap-2">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={tabButtonClass(activeTab === tab.id)}
                aria-pressed={activeTab === tab.id}
                disabled={saving}
                onClick={() => setActiveTab(tab.id)}
                title={tab.tip}
              >
                <div className="truncate text-xs font-semibold xl:text-sm">{tab.label}</div>
              </button>
            ))}
          </div>
        </div>

        <fieldset key={activeTab} disabled={locked} className={activeTab === 'mcp'
          ? 'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden'
          : 'min-h-0 min-w-0 flex-1 overflow-y-auto px-7 py-6 scrollbar-thin max-lg:px-4 [@media(max-height:540px)]:py-3'}>
          {activeTab === 'general' && <SettingsGeneralTab {...tabProps} />}
          {activeTab === 'appearance' && (
            <SettingsAppearanceTab {...tabProps} themeImport={themeImport} setThemeImport={setThemeImport} />
          )}
          {activeTab === 'llm' && <SettingsLlmTab {...tabProps} />}
          {activeTab === 'search' && <SettingsSearchTab {...tabProps} />}
          {activeTab === 'mcp' && (
            <McpSettingsPanel
              value={local.mcp}
              onChange={(mcp) => update({ mcp })}
              onOpenMarket={() => setShowMcpMarket(true)}
              lang={currentLang}
            />
          )}
          {activeTab === 'mentor' && <SettingsMentorTab {...tabProps} />}
          {activeTab === 'lsp' && (IS_LITE
            ? <SettingsKnowledgeGraph t={t} lang={currentLang} hasChanges={hasChanges} />
            : <SettingsLspTab {...tabProps} hasChanges={hasChanges} />)}
          {activeTab === 'advanced' && <SettingsAdvancedTab {...tabProps} />}
          {activeTab === 'app' && (
            <SettingsAppTab
              currentLang={currentLang}
              value={app.value}
              onChange={app.onChange}
              loadError={app.loadError}
              onOpenAppMarket={() => setShowAppMarket(true)}
            />
          )}

          {settingsError && activeTab !== 'mcp' && (
            <div className="mt-5 rounded-2xl border border-warn-bg bg-warn-bg px-4 py-3 text-sm text-warn">
              {settingsError}
            </div>
          )}
        </fieldset>

        {settingsError && activeTab === 'mcp' && (
          <div className="max-h-24 flex-shrink-0 overflow-y-auto border-t border-line px-7 py-3 [@media(max-height:540px)]:py-1">
            <div className="rounded-2xl border border-warn-bg bg-warn-bg px-4 py-3 text-sm text-warn">
              {settingsError}
            </div>
          </div>
        )}

        {saveError && (
          <div role="alert" className="flex max-h-24 items-center gap-3 overflow-y-auto break-words border-t border-line px-7 py-3 text-sm text-danger">
            <span className="min-w-0 flex-1">{saveError}</span>
            {!persistable && <SettingsRetryButton lang={currentLang} />}
          </div>
        )}
        {persistable && (form.conflicted || form.conflicts) && <SettingsConflict {...form} lang={currentLang} />}
        <div className="flex justify-end gap-3 border-t border-line bg-base px-7 py-5 [@media(max-height:540px)]:py-2">
          {(!IS_LITE || activeTab !== 'lsp') && (
            <SettingsTabReset tab={activeTab} app={app} local={local} update={update} t={t} disabled={locked} />
          )}
          <div className="flex-1" />
          <button
            onClick={close}
            disabled={saving}
            title={t.settingsCancelTip}
            className="px-5 py-2.5 text-sm text-fg-muted transition-colors hover:text-fg"
          >
            {t.cancel}
          </button>
          <button
            ref={submit}
            onClick={() => pendingImport ? setDiscardImport(true) : void save()}
            disabled={locked || form.conflicted}
            title={t.settingsSaveTip}
            className="rounded-xl bg-accent px-6 py-2.5 text-sm font-medium text-on-accent transition-shadow hover:shadow-md disabled:opacity-50"
          >
            {saving ? t.appPermSaving : t.save}
          </button>
        </div>
        {discardImport && (
          <DangerConfirmDialog title={t.themeCustomThemes} warning={t.themeCustomSaveDiscard}
            confirmLabel={t.themeCustomSaveOther} cancelLabel={t.cancel}
            onCancel={() => setDiscardImport(false)}
            onConfirm={() => { setDiscardImport(false); void save(); }}
          />
        )}
      </div>
      {showMcpMarket && (
        <McpMarketModal
          onClose={() => setShowMcpMarket(false)}
          mcp={local.mcp}
          onMcpChange={(mcp) => update({ mcp })}
        />
      )}
      {showAppMarket && (
        <AppMarketModal onClose={() => setShowAppMarket(false)} />
      )}
    </div>
  );
}
