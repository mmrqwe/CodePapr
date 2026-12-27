import { DEFAULT_LOCAL_BASE_URL, DEFAULT_MAX_CONTEXT_TOKENS, normalizeRequestBodyOverrides } from '@codepapr/api';
import { DEFAULT_MODEL_PROFILES, DEFAULT_SETTINGS } from './defaults';
import { resolveThinkingPayload, sanitizeExtraHeaders } from './modelProfiles';
import type { ApiMode, ModeConfig, ModelProfile, Settings } from './types';

type LegacyPrimary = Pick<ModelProfile, 'apiMode' | 'apiFormat' | 'thinkingEnabled' |
  'thinkingEffort' | 'thinkingBudgetTokens' | 'maxContextTokens' | 'temperature' | 'topP' | 'multimodalEnabled'>;
type LegacyMentor = Pick<ModelProfile, 'apiMode' | 'apiFormat' | 'maxTokens' | 'thinkingEnabled' |
  'thinkingEffort' | 'thinkingBudgetTokens'>;
type Modes = Record<ApiMode, ModeConfig>;

function normalizeModeConfig(
  input: unknown,
  defaults: ModeConfig,
): ModeConfig {
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    return {
      apiKey: typeof obj.apiKey === 'string' ? obj.apiKey.trim() : defaults.apiKey,
      baseURL: typeof obj.baseURL === 'string' ? obj.baseURL.trim() : defaults.baseURL,
      model: typeof obj.model === 'string' ? obj.model.trim() : defaults.model,
      fastModel: typeof obj.fastModel === 'string' ? obj.fastModel.trim() : defaults.fastModel,
      maxTokens: typeof obj.maxTokens === 'number' && Number.isFinite(obj.maxTokens) ? Math.floor(obj.maxTokens) : defaults.maxTokens,
    };
  }
  return { ...defaults };
}

const address = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const officialDeepSeek = (url: string) => /^https:\/\/api\.deepseek\.com(?::443)?(?:\/v1)?$/.test(url);

export function resolveApiMode(input: Partial<Settings>): ApiMode {
  const { apiMode, provider } = input;
  if (apiMode === 'deepseek' || apiMode === 'custom' || apiMode === 'local') return apiMode;
  if (provider) return provider === 'deepseek' ? 'deepseek' : 'custom';
  const url = address(input.baseURL);
  return !input.deepseek && !input.modelProfiles?.length && url && !officialDeepSeek(url) ? 'custom' : 'deepseek';
}

export const LEGACY_REVIEW_PROFILE = 'profile-legacy-review';

// A flat URL outside the official service contradicts the old provider flag.
// Keep the account available for review without opting it into either route.
export function needsEndpointReview(input: Partial<Settings>, mode: ApiMode): boolean {
  const url = address(input.baseURL);
  return mode === 'deepseek' && !input.deepseek && !!url && !officialDeepSeek(url);
}

/** Old settings used either per-mode objects or a single flat set of fields. */
export function legacyModes(input: Partial<Settings>, mode: ApiMode): Modes {
  const legacy = !Array.isArray(input.modelProfiles) || !input.modelProfiles.length;
  function read(key: ApiMode) {
    if (legacy && key === 'deepseek' && needsEndpointReview(input, mode)) {
      return { ...DEFAULT_SETTINGS.deepseek, fastModel: '' };
    }
    const grouped = input[key];
    const flat = legacy && key === mode;
    const config = normalizeModeConfig(grouped ?? (flat ? input : undefined), DEFAULT_SETTINGS[key]);
    if (flat && grouped && typeof grouped.fastModel !== 'string' && typeof input.fastModel === 'string'
        && address(input.baseURL) === address(config.baseURL)) {
      config.fastModel = input.fastModel.trim();
    }
    if (key === 'deepseek') config.baseURL = '';
    if (key === 'local' && !config.baseURL) config.baseURL = DEFAULT_LOCAL_BASE_URL;
    return config;
  }
  return { deepseek: read('deepseek'), custom: read('custom'), local: read('local') };
}

function fastProfile(input: Partial<Settings>, primary: ModelProfile, model: string): ModelProfile | undefined {
  if (!model) return;
  const url = trimmed(input.fastBaseURL);
  const key = trimmed(input.fastApiKey);
  const apiMode = input.fastApiMode === 'deepseek' || input.fastApiMode === 'local' || input.fastApiMode === 'custom'
    ? input.fastApiMode : url && primary.apiMode === 'deepseek' ? 'custom' : primary.apiMode;
  const sameMode = apiMode === primary.apiMode;
  const apiFormat = apiMode !== 'custom' ? 'openai'
    : input.fastApiFormat === 'openai' || input.fastApiFormat === 'response' || input.fastApiFormat === 'claude'
      ? input.fastApiFormat : sameMode ? primary.apiFormat : 'openai';
  const baseURL = apiMode === 'deepseek' ? '' : url || (sameMode ? primary.baseURL : DEFAULT_SETTINGS[apiMode].baseURL);
  const sameRoute = sameMode && apiFormat === primary.apiFormat && address(baseURL) === address(primary.baseURL);
  const requestBodyOverrides = normalizeRequestBodyOverrides(input.fastRequestBodyOverrides);
  if (sameMode && apiMode === 'deepseek' && !key && !requestBodyOverrides) return;
  return {
    id: 'profile-fast', name: '快速模型 (Fast)', apiMode, apiFormat, baseURL, model, apiKey: key,
    maxTokens: sameRoute ? primary.maxTokens : DEFAULT_SETTINGS[apiMode].maxTokens,
    maxContextTokens: sameRoute ? primary.maxContextTokens : DEFAULT_MAX_CONTEXT_TOKENS,
    extraHeaders: sameRoute && (!key || key === primary.apiKey) ? primary.extraHeaders : undefined,
    requestBodyOverrides, thinkingEnabled: false, thinkingEffort: '', thinkingBudgetTokens: 0,
    thinkingPayload: resolveThinkingPayload(undefined, apiMode), multimodalEnabled: false,
  };
}

/** Synthesize per-role profiles once. Subsequent saves only use profile data. */
export function buildSynthesizedProfiles(
  input: Partial<Settings>, modes: Modes, active: LegacyPrimary, mentor: LegacyMentor,
): ModelProfile[] {
  const profiles: ModelProfile[] = DEFAULT_MODEL_PROFILES.map(profile => {
    const config = modes[profile.apiMode];
    const model = profile.id === 'profile-deepseek-fast' ? config.fastModel : config.model;
    return {
      ...profile, model: model || profile.model, apiKey: config.apiKey, baseURL: config.baseURL,
      maxTokens: config.maxTokens > 0 ? config.maxTokens : profile.maxTokens,
      apiFormat: profile.apiMode === 'custom' ? active.apiFormat : profile.apiFormat,
    };
  });
  const mode = active.apiMode;
  const primary = profiles.find(p => p.id === 'profile-' + mode)!;
  const current = modes[mode];
  const flat = address(input.baseURL);
  const switched = !!flat && (mode === 'deepseek' ? !officialDeepSeek(flat) : flat !== address(current.baseURL));
  // Keep route-specific fields together. A stale flat address can survive
  // switching back to a previously configured model in old app versions.
  Object.assign(primary, active, {
    apiFormat: mode === 'custom' ? active.apiFormat : 'openai',
    model: current.model,
    extraHeaders: switched ? undefined : sanitizeExtraHeaders(input.extraHeaders),
    requestBodyOverrides: switched ? undefined : normalizeRequestBodyOverrides(input.requestBodyOverrides),
    thinkingPayload: resolveThinkingPayload(input.thinkingPayload, mode),
  });
  if (needsEndpointReview(input, mode)) {
    const { apiKey, baseURL, model, fastModel, maxTokens } = normalizeModeConfig(input, DEFAULT_SETTINGS.deepseek);
    const recovered: ModelProfile = {
      ...active, apiMode: 'custom', apiKey, baseURL, model, maxTokens,
      id: LEGACY_REVIEW_PROFILE,
      name: input.lang === 'en' ? 'Legacy address (review)' : input.lang === 'zh-TW' ? '舊版地址（請核對）' : '旧版地址（请核对）',
      extraHeaders: sanitizeExtraHeaders(input.extraHeaders),
      requestBodyOverrides: normalizeRequestBodyOverrides(input.requestBodyOverrides),
      thinkingPayload: resolveThinkingPayload(input.thinkingPayload, 'custom'),
    };
    profiles.push(recovered);
    if (trimmed(input.fastModel)) {
      const fast = fastProfile(input, recovered, fastModel);
      if (fast) profiles.push({ ...fast, id: 'profile-legacy-fast', name: recovered.name + ' · Fast' });
    }
  } else {
    const fast = fastProfile(switched ? {} : input, primary, current.fastModel);
    if (fast) profiles.push(fast);
  }

  const model = trimmed(input.mentorModel);
  const baseURL = trimmed(input.mentorBaseURL);
  const apiKey = trimmed(input.mentorApiKey);
  if (model || baseURL || apiKey) {
    profiles.push({
      ...mentor, id: 'profile-mentor', name: '导师模型 (Mentor)', baseURL, apiKey,
      extraHeaders: sanitizeExtraHeaders(input.mentorExtraHeaders),
      requestBodyOverrides: normalizeRequestBodyOverrides(input.mentorRequestBodyOverrides),
      model: model || 'claude-sonnet-4-20250514', maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      temperature: 0.7, topP: 0.9, multimodalEnabled: true,
      thinkingPayload: resolveThinkingPayload(input.mentorThinkingPayload, mentor.apiMode),
    });
  }
  return profiles;
}
