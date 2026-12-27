import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  claudeProfileOptions,
  isRequestBodyOverrideField,
  normalizeRequestBodyOverrides,
} from '@codepapr/api';
import type { RequestBodyOverrides } from '@codepapr/types';
import type { Lang, ModelProfile } from '../../store/agentStore';
import type { Translation } from './types';
import { normalizeLang } from '../../utils/i18n';
import { useUnsavedDraft } from '../../hooks/useUnsavedDraft';
import { profileDisplayName } from './profileDisplayName';
import { useSettingsDialog } from './useSettingsDialog';
import { TextField, ToggleField } from '../forms';
import { MODEL_PRESETS } from './constants';
import { ConnectionTestButton } from './ConnectionTestButton';
import { testProfileConnection } from './testConnection';
import {
  filterModelCatalog,
  formatListModelsError,
  listModelsForProfile,
  profileModelsCacheKey,
  resolveProfileModelsBaseURL,
} from './listProfileModels';
import { isReservedHeaderName } from '../../store/internals/settingsNormalizer';

import { ProfileThinkingFields } from './ProfileThinkingFields';
import { ProfileParameters } from './ProfileParameters';
import { ProfileEndpointFields } from './ProfileEndpointFields';

interface HeaderRow {
  key: string;
  value: string;
  scope: string;
}

function credentialScope(profile: ModelProfile): string {
  return profile.apiMode + '\0' + (resolveProfileModelsBaseURL(profile) ?? '');
}

function initialBodyText(profile: ModelProfile): string {
  return profile.requestBodyOverrides ? JSON.stringify(profile.requestBodyOverrides, null, 2) : '';
}

const reviewCopy = {
  en: {
    message: 'API address changed. The previous API key or request headers are still here. Replace, remove or confirm them before sending or saving.',
    reuse: 'Use at this address', remove: 'Remove previous credentials',
  },
  'zh-TW': {
    message: 'API 位址已變更。已保留原位址的 API Key 或請求標頭，請替換、移除或確認沿用後再傳送或儲存。',
    reuse: '在此位址沿用', remove: '移除原位址的憑證',
  },
  'zh-CN': {
    message: 'API 地址已变更。已保留原地址的 API Key 或请求头，请替换、移除或确认沿用后再发送或保存。',
    reuse: '在此地址沿用', remove: '移除原地址的凭据',
  },
};

function rowsToHeaders(rows: HeaderRow[]): Record<string, string> | undefined {
  const merged: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    const value = row.value.trim();
    if (key && value && !isReservedHeaderName(key)) {
      merged[key] = value;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function parseBodyOverrides(value: string):
  | { valid: true; overrides?: RequestBodyOverrides }
  | { valid: false } {
  if (!value.trim()) return { valid: true };
  try {
    const body: unknown = JSON.parse(value);
    if (body && typeof body === 'object' && !Array.isArray(body) &&
        Object.keys(body).every(isRequestBodyOverrideField)) {
      return { valid: true, overrides: normalizeRequestBodyOverrides(body) };
    }
  } catch {
    return { valid: false };
  }
  return { valid: false };
}

export interface ProfileEditorModalProps {
  profile: ModelProfile;
  isOpen: boolean;
  creating?: boolean;
  onSave: (updated: ModelProfile) => void;
  onClose: () => void;
  t: Translation;
  currentLang: Lang;
}

export function ProfileEditorModal({
  profile,
  isOpen,
  creating = false,
  onSave,
  onClose,
  t,
  currentLang: language,
}: ProfileEditorModalProps) {
  const currentLang = normalizeLang(language);
  const { titleId, dialogProps } = useSettingsDialog(onClose, isOpen);
  const [draft, setDraft] = useState<ModelProfile>({ ...profile });
  const [keyScope, setKeyScope] = useState(() => credentialScope(profile));
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [bodyOverridesText, setBodyOverridesText] = useState('');
  const bodyOverridesId = useId();
  const [fetchedModels, setFetchedModels] = useState<string[] | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const [fetchStatus, setFetchStatus] = useState<'idle' | 'fetching'>('idle');
  const [fetchError, setFetchError] = useState('');
  const catalogCacheRef = useRef<Map<string, string[]>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const scope = credentialScope(draft);
  const previousKey = !!draft.apiKey.trim() && keyScope !== scope;
  const needsReview = previousKey || headerRows.some(row => row.value.trim() && row.scope !== scope);
  const review = reviewCopy[currentLang];
  const requestProfile = useMemo(() => ({ ...draft, extraHeaders: rowsToHeaders(headerRows) }), [draft, headerRows]);
  const catalogKey = needsReview ? null : profileModelsCacheKey(requestProfile);
  useUnsavedDraft(() => {
    if (!isOpen) return false;
    if ((Object.keys(draft) as Array<keyof ModelProfile>).some(key => draft[key] !== profile[key])) return true;
    // Include partially typed rows and invalid JSON that cannot yet be saved.
    const headers = Object.entries(profile.extraHeaders ?? {});
    const rows = headerRows.filter(row => row.key || row.value);
    return bodyOverridesText !== initialBodyText(profile) || rows.length !== headers.length ||
      rows.some(({ key, value }, i) => key !== headers[i]?.[0] || value !== headers[i]?.[1]);
  });

  // Reset draft when modal opens for a different profile
  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    catalogCacheRef.current = new Map();
    setDraft({ ...profile });
    const originalScope = credentialScope(profile);
    setKeyScope(originalScope);
    setHeaderRows(
      Object.entries(profile.extraHeaders ?? {}).map(([key, value]) => ({ key, value, scope: originalScope }))
    );
    setBodyOverridesText(initialBodyText(profile));
    setFetchedModels(null);
    setModelFilter('');
    setFetchStatus('idle');
    setFetchError('');
  }, [profile, isOpen]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setFetchStatus('idle');
    setFetchError('');
    setModelFilter('');
    const cached = catalogKey ? catalogCacheRef.current.get(catalogKey) : null;
    setFetchedModels(cached ?? null);
  }, [catalogKey]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const bodyOverrides = useMemo(() => parseBodyOverrides(bodyOverridesText), [bodyOverridesText]);
  const profileToSave = useMemo(() => bodyOverrides.valid && !needsReview ? {
    ...requestProfile,
    requestBodyOverrides: bodyOverrides.overrides,
  } : undefined, [bodyOverrides, needsReview, requestProfile]);

  if (!isOpen) return null;

  const update = (patch: Partial<ModelProfile>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const isLocal = draft.apiMode === 'local';
  const claude = draft.apiMode === 'custom' && draft.apiFormat === 'claude'
    ? claudeProfileOptions(draft.baseURL, draft.model, !!draft.thinkingEnabled, draft.maxTokens)
    : undefined;
  const fields = { draft, update, t, currentLang, claude };

  const modelPresets =
    draft.apiMode === 'deepseek'
      ? MODEL_PRESETS.deepseek
      : draft.apiMode === 'local'
      ? MODEL_PRESETS.local
      : MODEL_PRESETS[draft.apiFormat] || [];

  const handleTestConnection = (signal: AbortSignal) => {
    if (needsReview) throw new Error(review.message);
    if (!profileToSave) throw new Error(t.requestBodyOverridesInvalid);
    return testProfileConnection(profileToSave, currentLang, signal);
  };

  const handleFetchModels = async () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setFetchStatus('idle');
      return;
    }

    if (!catalogKey) return;
    const cached = catalogCacheRef.current.get(catalogKey);
    if (cached) {
      setFetchedModels(cached);
      setFetchError('');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setFetchStatus('fetching');
    setFetchError('');
    try {
      const ids = await listModelsForProfile(requestProfile, { signal: controller.signal });
      if (abortRef.current !== controller) {
        return;
      }
      catalogCacheRef.current.set(catalogKey, ids);
      setFetchedModels(ids);
    } catch (err) {
      if (abortRef.current !== controller) {
        return;
      }
      setFetchedModels(null);
      setFetchError(formatListModelsError(err, t, requestProfile));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setFetchStatus('idle');
      }
    }
  };

  const catalogOptions = fetchedModels ? filterModelCatalog(fetchedModels, modelFilter) : [];
  const modelInCatalog = Boolean(fetchedModels?.includes(draft.model.trim()));
  const datalistModels = fetchedModels ?? modelPresets;
  // 译名只用于展示，未编辑名称时提交的仍是原始 draft.name。
  const displayName = profileDisplayName(draft, currentLang);

  return (
    <div
      {...dialogProps}
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay backdrop-blur-sm p-4 overflow-y-auto"
    >
      <div className="relative flex max-h-[94vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3">
          <div className="flex min-w-0 items-baseline gap-3">
            <h3 id={titleId} className="shrink-0 text-base font-bold text-fg">
              {creating ? t.newProfileModalTitle : t.editProfileModalTitle}
            </h3>
            <p className="truncate text-xs text-fg-muted" title={displayName}>
              {displayName || t.unnamedProfile}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t.cancel}
            className="rounded-lg p-1.5 text-fg-muted hover:bg-raised hover:text-fg transition-colors"
          >
            ✕
          </button>
        </div>

        <div className="min-h-0 scroll-py-5 space-y-3 overflow-y-auto overscroll-contain px-5 py-4 scrollbar-thin">
          <ProfileEndpointFields key={'endpoint-' + profile.id} draft={draft} creating={creating}
            displayName={displayName} update={update} currentLang={currentLang} t={t} />

          {needsReview && (
            <div role="alert" className="space-y-2 rounded-xl border border-accent-soft bg-accent-soft p-3 text-sm text-fg">
              <p>{review.message}</p>
              <div className="flex flex-wrap gap-4">
                <button type="button" className="font-medium text-accent-text underline" onClick={() => {
                  setKeyScope(scope);
                  setHeaderRows(rows => rows.map(row => ({ ...row, scope })));
                }}>{review.reuse}</button>
                <button type="button" className="text-danger underline" onClick={() => {
                  if (previousKey) update({ apiKey: '' });
                  setHeaderRows(rows => rows.filter(row => row.scope === scope || !row.value.trim()));
                }}>{review.remove}</button>
              </div>
            </div>
          )}

          <TextField
            label={
              <>
                {t.apiKey}
                {isLocal && t.localKeyOptional}
              </>
            }
            type="password"
            aria-label={t.apiKey}
            value={draft.apiKey}
            onChange={(e) => {
              if (e.target.value.trim() !== draft.apiKey.trim()) setKeyScope(scope);
              update({ apiKey: e.target.value });
            }}
            placeholder={
              isLocal
                ? t.localKeyHint
                : draft.apiMode === 'custom' && draft.apiFormat === 'claude'
                ? 'sk-ant-...'
                : 'sk-...'
            }
          />

          <div>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">
                <TextField
                  label={t.modelName}
                  aria-label={t.modelName}
                  value={draft.model}
                  list="profile-model-presets"
                  onChange={(e) => update({ model: e.target.value })}
                  placeholder={t.modelNamePlaceholder}
                >
                  <datalist id="profile-model-presets">
                    {datalistModels.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                </TextField>
              </div>
              <button
                type="button"
                onClick={() => void handleFetchModels()}
                disabled={needsReview}
                aria-label={fetchStatus === 'fetching' ? t.cancel : t.fetchModels}
                title={fetchStatus === 'fetching' ? t.cancel : t.fetchModels}
                className="mb-0 shrink-0 rounded-xl border border-accent-soft px-4 py-[0.7rem] text-xs font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
              >
                {fetchStatus === 'fetching' ? (
                  <span className="inline-flex items-center gap-2">
                    <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
                    {t.fetchingModels}
                  </span>
                ) : (
                  t.fetchModels
                )}
              </button>
            </div>
            {fetchError && (
              <div role="alert" className="mt-2 rounded-lg border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
                {fetchError}
              </div>
            )}
            {fetchedModels && fetchedModels.length > 0 && (
              <div className="mt-2 space-y-2">
                <p className="text-[10px] leading-relaxed text-fg-dim">
                  {t.fetchModelsSuccess.replace('{count}', String(fetchedModels.length))}
                  {!modelInCatalog && draft.model.trim() ? ` ${t.customModelNotInList}` : ''}
                </p>
                {fetchedModels.length > 12 && (
                  <input
                    value={modelFilter}
                    aria-label={t.filterModels}
                    onChange={(e) => setModelFilter(e.target.value)}
                    placeholder={t.filterModels}
                    className="w-full rounded-xl border border-line bg-base px-4 py-2 text-xs text-fg placeholder:text-fg-muted focus:border-accent-soft focus:outline-none"
                  />
                )}
                <select
                  aria-label={t.selectFromModelList}
                  value={catalogOptions.includes(draft.model.trim()) ? draft.model.trim() : ''}
                  onChange={(e) => {
                    if (e.target.value) {
                      update({ model: e.target.value });
                    }
                  }}
                  className="w-full cursor-pointer rounded-xl border border-line bg-base px-4 py-2.5 text-sm text-fg focus:border-accent-soft focus:outline-none"
                >
                  <option value="" disabled>
                    {t.selectFromModelList}
                  </option>
                  {catalogOptions.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          <ProfileThinkingFields
            key={JSON.stringify([draft.id, draft.apiMode, draft.apiFormat, draft.model])}
            {...fields}
          />

          {/* Multimodal Vision */}
          <div className="rounded-xl border border-line bg-base p-4">
            <ToggleField
              checked={draft.multimodalEnabled ?? false}
              onChange={(checked) => update({ multimodalEnabled: checked })}
              label={t.multimodalLabel}
              desc={t.multimodalDesc}
            />
          </div>

          {/* Extra Request Headers */}
          <div className="rounded-xl border border-line bg-base p-4 space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
              {t.extraHeadersLabel}
            </div>
            <p className="text-xs leading-relaxed text-fg-dim">{t.extraHeadersHint}</p>
            {headerRows.map((row, index) => {
              const reserved = isReservedHeaderName(row.key);
              return (
                <div key={index} className="flex items-center gap-2">
                  <input
                    value={row.key}
                    onChange={(e) =>
                      setHeaderRows((prev) =>
                        prev.map((r, i) => (i === index ? { ...r, key: e.target.value } : r))
                      )
                    }
                    placeholder={t.extraHeadersKeyPlaceholder}
                    aria-label={`${t.extraHeadersKeyPlaceholder} ${index + 1}`}
                    className={`min-w-0 flex-1 rounded-lg border bg-base px-3 py-1.5 text-xs text-fg focus:outline-none ${
                      reserved ? 'border-danger text-danger' : 'border-line focus:border-accent-soft'
                    }`}
                  />
                  <input
                    value={row.value}
                    onChange={(e) => {
                      const value = e.target.value;
                      setHeaderRows(rows => rows.map((r, i) => i === index
                        ? { ...r, value, scope: value.trim() === r.value.trim() ? r.scope : scope }
                        : r));
                    }}
                    placeholder={t.extraHeadersValuePlaceholder}
                    aria-label={`${t.extraHeadersValuePlaceholder} ${index + 1}`}
                    className="min-w-0 flex-1 rounded-lg border border-line bg-base px-3 py-1.5 text-xs text-fg focus:border-accent-soft focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setHeaderRows((prev) => prev.filter((_, i) => i !== index))}
                    aria-label={`${currentLang === 'en' ? 'Remove header' : currentLang === 'zh-TW' ? '移除請求標頭' : '移除请求头'} ${index + 1}`}
                    className="shrink-0 rounded-lg p-1.5 text-fg-muted hover:bg-raised hover:text-fg transition-colors"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
            {headerRows.some((row) => isReservedHeaderName(row.key)) && (
              <p className="text-xs text-danger">{t.extraHeadersReserved}</p>
            )}
            <button
              type="button"
              onClick={() => setHeaderRows((prev) => [...prev, { key: '', value: '', scope }])}
              className="rounded-lg border border-line px-3 py-1.5 text-xs text-fg-muted hover:border-line-strong hover:text-fg transition-colors"
            >
              + {t.extraHeadersAdd}
            </button>
          </div>

          <div className="rounded-xl border border-line bg-base p-4 space-y-3">
            <label htmlFor={bodyOverridesId} className="text-xs font-semibold uppercase tracking-wider text-fg-muted">
              {t.requestBodyOverridesLabel}
            </label>
            <p id={bodyOverridesId + '-hint'} className="text-xs leading-relaxed text-fg-dim">
              {t.requestBodyOverridesHint}
            </p>
            <textarea
              id={bodyOverridesId}
              aria-describedby={bodyOverridesId + (bodyOverrides.valid ? '-hint' : '-error')}
              aria-invalid={!bodyOverrides.valid}
              spellCheck={false}
              rows={4}
              value={bodyOverridesText}
              onChange={(e) => setBodyOverridesText(e.target.value)}
              placeholder={'{\n  "temperature": null,\n  "reasoning_effort": "high"\n}'}
              className="w-full resize-y rounded-lg border border-line bg-base px-3 py-2 font-mono text-xs text-fg focus:border-accent-soft focus:outline-none"
            />
            {!bodyOverrides.valid && (
              <p id={bodyOverridesId + '-error'} className="text-xs text-danger">{t.requestBodyOverridesInvalid}</p>
            )}
          </div>
          <ProfileParameters key={'limits-' + profile.id} {...fields} />
        </div>

        {/* Footer actions */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-t border-line bg-raised px-5 py-3">
          <fieldset disabled={needsReview} className="max-h-[25vh] min-w-0 overflow-y-auto scrollbar-thin">
            <ConnectionTestButton
              target={profileToSave}
              targetName={displayName || t.unnamedProfile}
              labels={{
                idle: t.testProfileConnection,
                connecting: t.llmTestConnecting,
                timeout: t.connectionTimedOut,
                success: t.llmTestSuccess,
                failedPrefix: t.llmTestFailed,
              }}
              onTest={handleTestConnection}
            />
          </fieldset>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-line px-4 py-2 text-xs text-fg-muted hover:border-line-strong hover:text-fg transition-colors"
            >
              {t.cancel}
            </button>
            <button
              type="button"
              onClick={() => { if (profileToSave) onSave(profileToSave); }}
              disabled={!profileToSave}
              className="rounded-xl bg-accent px-5 py-2 text-xs font-semibold text-on-accent shadow-sm hover:opacity-90 transition-opacity disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t.saveProfile}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
