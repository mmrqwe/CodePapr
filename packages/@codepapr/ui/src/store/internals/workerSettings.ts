/**
 * Settings → WorkerAgentSettings 装配（纯函数，桌面 worker/sidecar 与
 * headless harness 共用）。独立成文件：headlessHarness 需要在 Node 侧
 * 复用同一映射，不能连带 import providerFactory 的 env/主题依赖。
 */
import type { WorkerAgentRuntimeConfig, WorkerAgentSettings } from '../../agent/agentWorkerProtocol';
import { effectiveMaxContextTokens } from '../../utils/contextLimits';
import { resolveFastProfile, resolveMentorProfile, resolveProviderName, sanitizeExtraHeaders } from './settingsNormalizer';
import type { CompactionSettings, Settings } from './types';

type PrimaryProviderRoute = Pick<WorkerAgentSettings, 'apiMode' | 'apiFormat' | 'apiKey' | 'baseURL'>;
type FastProviderRouteSettings = PrimaryProviderRoute & Pick<WorkerAgentSettings,
  'extraHeaders' | 'fastApiMode' | 'fastApiFormat' | 'fastApiKey' | 'fastBaseURL' | 'fastExtraHeaders'>
  & Partial<Pick<Settings, 'fastProfileId' | 'modelProfiles'>>;
type MentorProviderRouteSettings = PrimaryProviderRoute & Pick<WorkerAgentSettings,
  'mentorApiMode' | 'mentorApiFormat' | 'mentorApiKey' | 'mentorBaseURL'>;

function resolveTierProviderRoute(
  settings: PrimaryProviderRoute,
  apiMode: WorkerAgentSettings['apiMode'],
  apiFormat: WorkerAgentSettings['apiFormat'],
  selectedBaseURL?: string,
  selectedApiKey?: string,
) {
  const sameProvider = apiMode === settings.apiMode && apiFormat === settings.apiFormat;
  const primaryBase = settings.baseURL.trim().replace(/\/+$/, '');
  const baseURL = selectedBaseURL?.trim().replace(/\/+$/, '') || (sameProvider ? primaryBase : '');
  const sameRoute = sameProvider && baseURL === primaryBase;
  return {
    apiMode,
    apiFormat,
    baseURL,
    apiKey: selectedApiKey?.trim() || (sameRoute ? settings.apiKey.trim() : ''),
    sameRoute,
  };
}

export function resolveFastProviderRoute(settings: FastProviderRouteSettings) {
  const { sameRoute, ...route } = resolveTierProviderRoute(
    settings,
    settings.fastApiMode ?? settings.apiMode,
    settings.fastApiFormat ?? settings.apiFormat,
    settings.fastBaseURL,
    settings.fastApiKey,
  );
  // Resolve profile-specific routing headers before crossing the worker boundary.
  // A CLI or runtime override can replace the flattened endpoint independently.
  if (settings.fastProfileId) {
    const profile = settings.modelProfiles?.find(item => item.id === settings.fastProfileId);
    const matches = profile && profile.apiMode === route.apiMode && profile.apiFormat === route.apiFormat
      && profile.baseURL.trim().replace(/\/+$/, '') === route.baseURL;
    return { ...route, extraHeaders: matches ? sanitizeExtraHeaders(profile.extraHeaders) : undefined };
  }
  const extraHeaders = settings.fastExtraHeaders !== undefined
    ? settings.fastExtraHeaders ?? undefined
    : sameRoute && route.apiKey === settings.apiKey.trim() ? settings.extraHeaders : undefined;
  return { ...route, extraHeaders };
}

export function resolveMentorProviderRoute(settings: MentorProviderRouteSettings) {
  const { apiMode, apiFormat, baseURL, apiKey } = resolveTierProviderRoute(
    settings,
    settings.mentorApiMode ?? 'custom',
    settings.mentorApiFormat,
    settings.mentorBaseURL,
    settings.mentorApiKey,
  );
  return { apiMode, apiFormat, baseURL, apiKey };
}

/** The flattened settings already contain the primary profile's effective values. */
export function chatProfileOverride(settings: Settings, tier: WorkerAgentRuntimeConfig['chatTier']) {
  if (tier === 'fast') return resolveFastProfile(settings);
  if (tier === 'mentor') return resolveMentorProfile(settings);
  return undefined;
}

export function profileContextWindow(settings: Settings | WorkerAgentSettings, tier: 'primary' | 'fast' | 'mentor'): number {
  if (tier === 'primary') return effectiveMaxContextTokens(settings);
  const override = 'modelProfiles' in settings
    ? chatProfileOverride(settings, tier)?.maxContextTokens : settings.subagentContextTokens?.[tier];
  return effectiveMaxContextTokens({ maxContextTokens: override ?? settings.maxContextTokens });
}

/** Resolve the summarizer's original window before applying a chat-specific override. */
export function chatCompactionSettings(
  settings: Settings | WorkerAgentSettings,
  window = settings.maxContextTokens,
): CompactionSettings {
  return {
    ...settings,
    maxContextTokens: window,
    compactorMaxContextTokens: profileContextWindow(settings, settings.compactionModel),
  };
}

/** The same slot supplies endpoint, credentials, format and overrides on both runtimes. */
export function resolveChatProviderRoute(
  settings: Settings | WorkerAgentSettings,
  tier: WorkerAgentRuntimeConfig['chatTier'],
) {
  const route = tier === 'fast'
    ? { ...resolveFastProviderRoute(settings), requestBodyOverrides: settings.fastRequestBodyOverrides }
    : tier === 'mentor'
      ? { ...resolveMentorProviderRoute(settings), extraHeaders: settings.mentorExtraHeaders, requestBodyOverrides: settings.mentorRequestBodyOverrides }
      : { apiMode: settings.apiMode, apiFormat: settings.apiFormat, apiKey: settings.apiKey,
          baseURL: settings.baseURL, extraHeaders: settings.extraHeaders, requestBodyOverrides: settings.requestBodyOverrides };
  return { ...route, provider: resolveProviderName(route), streamIdleTimeoutMs: settings.streamIdleTimeoutMs };
}

export function toWorkerAgentSettings(settings: Settings): WorkerAgentSettings {
  return {
    apiMode: settings.apiMode,
    apiFormat: settings.apiFormat,
    provider: resolveProviderName(settings),
    baseURL: settings.baseURL,
    apiKey: settings.apiKey,
    model: settings.model,
    extraHeaders: settings.extraHeaders,
    requestBodyOverrides: settings.requestBodyOverrides,
    agentToolProfile: settings.agentToolProfile,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    maxToolRounds: settings.maxToolRounds,
    thinkingEnabled: settings.thinkingEnabled,
    thinkingEffort: settings.thinkingEffort,
    thinkingBudgetTokens: settings.thinkingBudgetTokens,
    thinkingPayload: settings.thinkingPayload,
    lang: settings.lang,
    fastModelEnabled: settings.fastModelEnabled,
    fastModel: settings.fastModel,
    fastApiMode: settings.fastApiMode,
    fastApiFormat: settings.fastApiFormat,
    fastApiKey: settings.fastApiKey,
    fastBaseURL: settings.fastBaseURL,
    fastExtraHeaders: resolveFastProviderRoute(settings).extraHeaders ?? null,
    fastRequestBodyOverrides: settings.fastRequestBodyOverrides,
    mentorEnabled: settings.mentorEnabled,
    mentorModel: settings.mentorModel,
    mentorBaseURL: settings.mentorBaseURL,
    mentorApiKey: settings.mentorApiKey,
    mentorApiFormat: settings.mentorApiFormat,
    mentorApiMode: settings.mentorApiMode,
    ...(settings.mentorExtraHeaders ? { mentorExtraHeaders: settings.mentorExtraHeaders } : {}),
    mentorRequestBodyOverrides: settings.mentorRequestBodyOverrides,
    mentorMaxTokens: settings.mentorMaxTokens,
    mentorThinkingEnabled: settings.mentorThinkingEnabled,
    mentorThinkingEffort: settings.mentorThinkingEffort,
    mentorThinkingBudgetTokens: settings.mentorThinkingBudgetTokens,
    mentorThinkingPayload: settings.mentorThinkingPayload,
    exploreTopP: settings.exploreTopP,
    exploreMaxTokens: settings.exploreMaxTokens,
    exploreThinkingEnabled: settings.exploreThinkingEnabled,
    exploreTemperature: settings.exploreTemperature,
    exploreMaxToolRounds: settings.exploreMaxToolRounds,
    exploreMaxDepth: settings.exploreMaxDepth,
    exploreModelTier: settings.exploreModelTier,
    scoutTopP: settings.scoutTopP,
    scoutMaxTokens: settings.scoutMaxTokens,
    scoutThinkingEnabled: settings.scoutThinkingEnabled,
    scoutTemperature: settings.scoutTemperature,
    scoutMaxToolRounds: settings.scoutMaxToolRounds,
    scoutMaxDepth: settings.scoutMaxDepth,
    scoutModelTier: settings.scoutModelTier,
    appSubAgentModelTier: settings.appSubAgentModelTier,
    appSubAgentThinkingEnabled: settings.appSubAgentThinkingEnabled,
    appSubAgentMaxToolRounds: settings.appSubAgentMaxToolRounds,
    mcp: settings.mcp,
    graphToolTimeoutMs: settings.graphToolTimeoutMs,
    toolIpcTimeoutMs: settings.toolIpcTimeoutMs,
    streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    multimodalEnabled: settings.multimodalEnabled,
    multimodalModelTier: settings.multimodalModelTier,
    toolOutputInterceptChars: settings.toolOutputInterceptChars,
    toolOutputOffloadChars: settings.toolOutputOffloadChars,
    toolOutputCeilingChars: settings.toolOutputCeilingChars,
    toolOutputPreviewChars: settings.toolOutputPreviewChars,
    toolOutputMiddleKeepChars: settings.toolOutputMiddleKeepChars,
    toolContextDefaultMode: settings.toolContextDefaultMode,
    toolContextOverrides: settings.toolContextOverrides,
    toolContextSummaryMaxChars: settings.toolContextSummaryMaxChars,
    toolContextAutoThresholdChars: settings.toolContextAutoThresholdChars,
    maxContextTokens: settings.maxContextTokens,
    subagentContextTokens: {
      fast: resolveFastProfile(settings).maxContextTokens,
      mentor: resolveMentorProfile(settings).maxContextTokens,
    },
    compactionModel: settings.compactionModel,
    compactionMaxTokens: settings.compactionMaxTokens,
    compactionTemperature: settings.compactionTemperature,
    searxngEnabled: settings.searxngEnabled,
    searxngBaseUrl: settings.searxngBaseUrl,
    searxngCategories: settings.searxngCategories,
    searxngTimeRange: settings.searxngTimeRange,
    searxngLanguage: settings.searxngLanguage,
    searxngSafeSearch: settings.searxngSafeSearch,
    searxngEngines: settings.searxngEngines,
  };
}

/** read_image 暴露判定（WorkerBackedAgent 注册层同源）。 */
export function resolveWorkerMultimodalEnabled(
  settings: WorkerAgentSettings,
  currentModel: string
): boolean {
  if (!settings.multimodalEnabled) return false;
  if (settings.multimodalModelTier === 'all') return true;
  const fastModel = settings.fastModel.trim();
  const isFastModel = settings.fastModelEnabled && fastModel.length > 0 && currentModel === fastModel;
  if (settings.multimodalModelTier === 'primary' && !isFastModel) return true;
  if (settings.multimodalModelTier === 'fast' && isFastModel) return true;
  return false;
}
