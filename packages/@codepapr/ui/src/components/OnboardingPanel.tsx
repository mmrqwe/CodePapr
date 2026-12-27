import { useEffect, useRef, useState, type FormEvent } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { mergeSettingsDraft, resolvePrimaryProfile, useAgentStore, type ModelProfile } from '../store/agentStore';
import { LEGACY_REVIEW_PROFILE } from '../store/internals/legacyModelProfiles';
import { hasSettingsConflict } from '../utils/appSettingsStorage';
import { getTranslation } from '../utils/i18n';
import { ToastContainer } from './ToastContainer';
import { SettingsRetryButton } from './settings/SettingsRetryButton';
import { useUnsavedDraft } from '../hooks/useUnsavedDraft';
import './OnboardingPanel.css';

const DEEPSEEK_MODELS = ['deepseek-v4-pro', 'deepseek-flash', 'deepseek-chat', 'deepseek-reasoner'];
const DEEPSEEK_KEYS_URL = 'https://platform.deepseek.com/api_keys';

interface OnboardingPanelProps {
  onDismiss: () => void;
  onOpenFullSettings: () => void;
}

export function OnboardingPanel({ onDismiss, onOpenFullSettings }: OnboardingPanelProps) {
  const settings = useAgentStore((state) => state.settings);
  const loaded = useAgentStore((state) => state._settingsPersistable);
  const t = getTranslation(settings.lang);
  const dialog = useRef<HTMLDialogElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const target = useRef<ModelProfile | undefined>(undefined);
  const [apiKey, setApiKey] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<'save' | 'reload'>();
  const [needsReview, setNeedsReview] = useState(false);
  const conflicted = useAgentStore(hasSettingsConflict);
  const [linkFailed, setLinkFailed] = useState(false);
  const recovered = settings.modelProfiles.find(profile => profile.id === LEGACY_REVIEW_PROFILE);
  const savedModel = settings.model || DEEPSEEK_MODELS[0];
  const model = selectedModel || savedModel;
  useUnsavedDraft((!!apiKey.trim() && apiKey.trim() !== settings.apiKey) || model !== savedModel);
  const models = Array.from(new Set([...DEEPSEEK_MODELS, savedModel]));
  const canSave = loaded && !busy && !needsReview && (conflicted || apiKey.trim().length > 0);
  const tr = (zh: string, tw: string, en: string) => settings.lang === 'en' ? en : settings.lang === 'zh-TW' ? tw : zh;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (loaded && !busy) keyInput.current?.focus();
  }, [loaded, busy]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setFailed(undefined);
    try {
      const store = useAgentStore.getState();
      // The draft key belongs to the profile shown when entry began. Never
      // carry it to a new target or replace a key saved elsewhere.
      const matches = (profile: ModelProfile) => profile.apiMode === 'deepseek' && !profile.apiKey &&
        (!target.current || JSON.stringify(target.current) === JSON.stringify(profile));
      if (conflicted) {
        await mergeSettingsDraft({}, ({ latest, edited }) => {
          if (edited.size || !matches(resolvePrimaryProfile(latest))) {
            setNeedsReview(true);
            throw new Error('Settings require review');
          }
        });
        return;
      }
      const { modelProfiles, primaryProfileId } = store.settings;
      const primary = modelProfiles.find((profile) => profile.id === primaryProfileId);
      if (!primary || !matches(primary)) {
        setNeedsReview(true);
        return;
      }
      await store.saveSettingsDraft({
        modelProfiles: modelProfiles.map((profile) =>
          profile === primary ? { ...profile, apiKey: apiKey.trim(), model } : profile
        ),
      });
      onDismiss();
    } catch {
      setFailed(conflicted ? 'reload' : 'save');
    } finally {
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={dialog}
      aria-labelledby="onboarding-title"
      aria-describedby="onboarding-description"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onDismiss();
      }}
      className="m-auto max-h-[94vh] w-[94vw] max-w-lg overflow-y-auto rounded-2xl border border-line bg-base p-0 text-fg shadow-2xl backdrop:bg-overlay backdrop:backdrop-blur-sm"
    >
      <form className="onboarding-form flex max-h-[calc(94vh-2px)] flex-col" onSubmit={(event) => void submit(event)} aria-busy={busy}>
        <div className="min-h-0 overflow-y-auto scrollbar-thin">
          <header className="flex items-center gap-3 border-b border-line px-6 py-5">
            <img src="/icon.svg" width="42" height="42" alt="" />
            <div>
              <h2 id="onboarding-title" className="text-lg font-semibold">
                {loaded ? t.onboardingTitle : t.onboardingReadError}
              </h2>
              <p id="onboarding-description" className="mt-1 text-sm text-fg-muted">
                {loaded ? t.onboardingSubtitle : t.onboardingReadHint}
              </p>
              {loaded && recovered && (
                <p role="status" className="mt-2 break-words text-sm">
                  {tr(
                    '旧地址与 DeepSeek 官方地址不符。请在完整设置中核对并选择已保留的配置',
                    '舊地址與 DeepSeek 官方地址不符。請在完整設定中核對並選擇已保留的配置',
                    'The previous address differs from the official DeepSeek address. Review this saved profile in full settings before selecting it.',
                  )} <strong>{recovered.name}</strong>
                </p>
              )}
            </div>
          </header>
          {loaded && (
            <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 px-6 py-5">
              <div>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <label htmlFor="onboarding-key" className="text-sm font-medium">{t.onboardingApiKeyLabel}</label>
                  <button type="button" title={DEEPSEEK_KEYS_URL}
                    onClick={() => void invoke('open_browser_target', { url: DEEPSEEK_KEYS_URL }).catch(() => setLinkFailed(true))}
                    className="text-xs font-medium text-accent-text underline-offset-2 hover:underline">
                    {t.onboardingGetKey} <span aria-hidden="true">↗</span>
                  </button>
                </div>
                {linkFailed && <p role="alert" className="mb-2 select-text break-all text-xs text-fg-soft">{DEEPSEEK_KEYS_URL}</p>}
                <div className="relative">
                  <input ref={keyInput} id="onboarding-key" type={showKey ? 'text' : 'password'}
                    value={apiKey} onChange={(e) => {
                      if (!apiKey.trim()) target.current = resolvePrimaryProfile(settings);
                      setApiKey(e.target.value);
                    }}
                    placeholder={t.onboardingApiKeyPlaceholder} spellCheck={false} autoComplete="off"
                    className="w-full rounded-xl border border-line bg-base px-3 py-2.5 pr-16 text-sm text-fg placeholder:text-fg-dim focus:border-accent focus:outline-none" />
                  <button type="button" aria-pressed={showKey} onClick={() => setShowKey((v) => !v)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-raised hover:text-fg">
                    {showKey ? t.onboardingHideKey : t.onboardingShowKey}
                  </button>
                </div>
              </div>
              <label className="flex flex-col gap-2 text-sm font-medium">
                {t.onboardingModelLabel}
                <select value={model} onChange={(e) => setSelectedModel(e.target.value)}
                  className="w-full rounded-xl border border-line bg-base px-3 py-2.5 font-normal text-fg focus:border-accent focus:outline-none">
                  {models.map((name) => <option key={name} value={name}>{name}</option>)}
                </select>
              </label>
              {!needsReview && !failed && !conflicted && <p className="text-xs leading-relaxed text-fg-muted">{t.onboardingHint}</p>}
              {needsReview ? (
                <p role="alert" className="text-sm text-danger">{tr(
                  '设置有冲突，密钥未保存。请在完整设置中核对模型和服务地址。离开此页后需重新输入密钥。',
                  '設定有衝突，金鑰未儲存。請在完整設定中核對模型和服務位址。離開此頁後需重新輸入金鑰。',
                  'Settings conflict. Your key was not saved. Review the model and server in full settings. You will need to re-enter the key after leaving this page.',
                )}</p>
              ) : failed === 'reload' ? (
                <p role="alert" className="text-sm text-danger">{tr(
                  '设置读取失败，输入已保留。请重试。', '設定讀取失敗，輸入已保留。請重試。',
                  'Settings could not be reloaded. Your input was kept. Try again.',
                )}</p>
              ) : conflicted ? (
                <p role="alert" className="text-sm text-warn">{tr(
                  '其他窗口已更改设置。重新读取会保留当前输入。',
                  '其他視窗已變更設定。重新讀取會保留目前輸入。',
                  'Another window changed settings. Reloading keeps your input.',
                )}</p>
              ) : failed && <p role="alert" className="text-sm text-danger">{t.onboardingSaveError}</p>}
            </fieldset>
          )}
        </div>
        <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t border-line px-6 py-4">
          {loaded && (
            <button type="button" disabled={busy} onClick={() => { onDismiss(); onOpenFullSettings(); }}
              className="text-left text-xs font-medium text-accent-text underline-offset-2 hover:underline">
              {needsReview || recovered ? tr('打开完整设置', '開啟完整設定', 'Open full settings') : t.onboardingUseOther}
            </button>
          )}
          <div className="ml-auto flex items-center gap-2">
            <button type="button" disabled={busy} onClick={onDismiss}
              className="rounded-xl border border-line px-4 py-2 text-sm text-fg-soft hover:bg-raised">
              {t.onboardingSkip}
            </button>
            {!loaded ? <SettingsRetryButton lang={settings.lang ?? 'zh-CN'} startup /> : <button type="submit" disabled={!canSave}
              className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:cursor-not-allowed disabled:opacity-50">
              {busy ? t.appPermSaving : conflicted ? tr('重新读取设置', '重新讀取設定', 'Reload settings') : t.onboardingSave}
            </button>}
          </div>
        </footer>
      </form>
      {/* A modal dialog makes the rest of the document inert, including toast actions. */}
      <ToastContainer />
    </dialog>
  );
}
