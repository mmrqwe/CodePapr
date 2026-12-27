import { useMemo, useRef } from 'react';
import { DEFAULT_LOCAL_BASE_URL } from '@codepapr/api';
import type { ApiFormat, ApiMode, ModelProfile } from '../../store/agentStore';
import { DEFAULT_MODEL_PROFILES } from '../../store/internals/defaults';
import { TextField } from '../forms';
import { CUSTOM_URL_PLACEHOLDERS, LOCAL_URL_PLACEHOLDER } from './constants';
import { hasDefaultProfileName } from './profileDisplayName';
import { profileTemplates } from './profileTemplates';
import type { ProfileFieldProps } from './types';

interface Props extends ProfileFieldProps {
  displayName: string;
  creating: boolean;
}

type Address = Pick<ModelProfile, 'apiFormat' | 'baseURL'>;

export function ProfileEndpointFields({ draft, displayName, creating, update, currentLang, t }: Props) {
  const templates = useMemo(() => profileTemplates(currentLang), [currentLang]);
  const autoName = useRef(creating || !draft.name.trim() || hasDefaultProfileName(draft));
  // These drafts belong to one editor. Never inherit a remote endpoint
  // just because the user switches the mode to Local.
  const addresses = useRef<Partial<Record<ApiMode, Address>>>({});

  function changeSource(patch: Partial<ModelProfile>) {
    const { apiMode, apiFormat, baseURL } = draft;
    if (patch.apiMode !== apiMode) addresses.current[apiMode] = { apiFormat, baseURL };
    // A built-in profile keeps its original stored name so it follows future language changes.
    const original = DEFAULT_MODEL_PROFILES.find(item => item.id === draft.id &&
      item.apiMode === patch.apiMode && item.model === patch.model);
    update({ ...patch, name: autoName.current && patch.name ? original?.name ?? patch.name : draft.name });
  }

  function switchMode(apiMode: ApiMode) {
    if (apiMode === draft.apiMode) return;
    const address = addresses.current[apiMode] ?? {
      apiFormat: 'openai', baseURL: apiMode === 'local' ? DEFAULT_LOCAL_BASE_URL : '',
    };
    changeSource({ apiMode, ...address });
  }

  return (
    <>
      <div className="grid items-end gap-4 sm:grid-cols-2">
        <div className="min-w-0">
          <label className="block text-xs font-semibold text-fg-muted uppercase tracking-[0.15em] mb-2">
            {t.profilePresetTemplate}
          </label>
          <select
            aria-label={t.profilePresetTemplate}
            value=""
            onChange={(event) => {
              const preset = templates[Number.parseInt(event.target.value, 10)];
              if (preset) changeSource(preset.fields);
            }}
            className="w-full cursor-pointer rounded-xl border border-line bg-base px-3 py-3 text-sm text-fg focus:border-accent-soft focus:outline-none"
          >
            <option value="" disabled>
              {currentLang === 'en' ? 'Choose a template' :
                currentLang === 'zh-TW' ? '選擇範本自動填入配置' : '选择模板自动填入配置'}
            </option>
            {templates.map((tpl, i) => (
              <option key={tpl.label} value={i}>
                {tpl.label}
              </option>
            ))}
          </select>
        </div>

        <TextField
          data-dialog-focus
          label={t.profileName}
          aria-label={t.profileName}
          value={displayName}
          onChange={(e) => {
            autoName.current = !e.target.value.trim();
            update({ name: e.target.value });
          }}
          placeholder={t.profileNamePlaceholder}
        />
      </div>

      {/* API Type selection */}
      <div>
        <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
          {t.apiType}
        </label>
        <div className="grid grid-cols-3 gap-2">
          {(['deepseek', 'custom', 'local'] as const).map((mode) => {
            const active = draft.apiMode === mode;
            const label =
              mode === 'deepseek'
                ? t.deepseekOfficial
                : mode === 'custom'
                ? t.customApi
                : currentLang === 'en'
                ? 'Local Model'
                : '本地模型';
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => switchMode(mode)}
                className={`rounded-xl border px-3 py-2.5 text-left text-xs font-semibold transition-colors ${
                  active
                    ? 'border-accent-soft bg-accent-soft text-accent-text shadow-[0_0_10px_rgba(99,102,241,0.1)]'
                    : 'border-line bg-base text-fg-muted hover:border-line-strong hover:text-fg'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Custom API Format */}
      {draft.apiMode === 'custom' && (
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-2 block text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
              {t.apiFormat}
            </label>
            <select
              aria-label={t.apiFormat}
              value={draft.apiFormat}
              onChange={(e) => update({ apiFormat: e.target.value as ApiFormat })}
              className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-2.5 text-sm text-fg focus:border-accent-soft focus:outline-none"
            >
              <option value="openai">OpenAI Chat Completions (/chat/completions)</option>
              <option value="response">Responses API (/responses)</option>
              <option value="claude">Claude Messages (/messages)</option>
            </select>
          </div>

          <TextField
            label={t.apiUrl}
            aria-label={t.apiUrl}
            value={draft.baseURL}
            onChange={(e) => update({ baseURL: e.target.value })}
            placeholder={CUSTOM_URL_PLACEHOLDERS[currentLang][draft.apiFormat]}
          />
        </div>
      )}

      {/* Local BaseURL */}
      {draft.apiMode === 'local' && (
        <TextField
          label={t.apiUrl}
          aria-label={t.apiUrl}
          value={draft.baseURL}
          onChange={(e) => update({ baseURL: e.target.value })}
          placeholder={LOCAL_URL_PLACEHOLDER}
        />
      )}
    </>
  );
}
