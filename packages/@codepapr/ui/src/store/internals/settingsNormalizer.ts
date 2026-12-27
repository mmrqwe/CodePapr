import { sanitizeMaxTokens, DEFAULT_MAX_CONTEXT_TOKENS } from '@codepapr/api';
import { normalizeMcpSettings } from '../../utils/mcpTypes';
import { normalizeLang } from '../../utils/i18n';
import { isBuiltinThemeId } from '../../theme/themes';
import { resolveTheme, validateCustomTheme } from '../../theme/themeEngine';
import type { CustomThemeRecord } from '../../theme/types';
import { ACCENT_PATTERN } from '../../theme/types';
import { DEFAULT_SETTINGS, normalizeCustomSystemPrompt } from './defaults';
import type { ApiFormat, ApiMode, Lang, ModelProfile, ProviderName, Settings, WorkspaceEntry } from './types';
import { normalizeLspDisabledFamilies } from '../../utils/lspFamilies';
import { modelSupportsVision } from '../../utils/visionRouting';

import { buildSynthesizedProfiles, legacyModes, needsEndpointReview, resolveApiMode } from './legacyModelProfiles';
import { normalizeModelProfiles, resolveThinkingPayload, sanitizeExtraHeaders } from './modelProfiles';

export { createDefaultProfile, isReservedHeaderName, resolveThinkingPayload, sanitizeExtraHeaders } from './modelProfiles';

export function normalizeRecentWorkspaces(
  input: unknown,
): WorkspaceEntry[] {
  if (!Array.isArray(input)) {
    return [];
  }
  const result: WorkspaceEntry[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const path = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!path) {
      continue;
    }
    const name = typeof entry.name === 'string'
      ? entry.name.trim()
      : path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    const lastOpenedAt = typeof entry.lastOpenedAt === 'number' ? entry.lastOpenedAt : 0;
    const pinned = entry.pinned === true;
    result.push({ path, name, lastOpenedAt, pinned });
    if (result.length >= 10) {
      break;
    }
  }
  return result;
}

/** 自定义主题清洗：逐条校验，非法记录直接丢弃（不阻塞设置加载）。 */
function normalizeCustomThemes(input: unknown): Record<string, CustomThemeRecord> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const result: Record<string, CustomThemeRecord> = {};
  for (const [id, raw] of Object.entries(input as Record<string, unknown>)) {
    const record = raw as CustomThemeRecord;
    if (validateCustomTheme(id, record).ok) {
      result[id] = record;
    }
  }
  return result;
}

export function normalizeSettings(
  input: Partial<Settings> & { theme?: string | null; goalMaxWallClockMs?: number } = {},
  source: 'edit' | 'stored' = 'edit',
): Settings {
  // 废弃字段不进入输出对象，避免再次持久化。
  const { theme: __legacyTheme, goalMaxWallClockMs: __legacyGoalRuntime, ...cleanInput } = input;
  const apiMode = resolveApiMode(input);
  const apiFormat: ApiFormat =
    input.apiFormat === 'claude' || input.apiFormat === 'response' || input.apiFormat === 'openai'
      ? input.apiFormat
      : input.provider === 'claude'
      ? 'claude'
      : input.provider === 'response'
      ? 'response'
      : 'openai';
  const migrated = legacyModes(input, apiMode);
  const activeConfig = migrated[apiMode];
  const temperature =
    typeof input.temperature === 'number' && Number.isFinite(input.temperature)
      ? Math.max(0, Math.min(2, input.temperature))
      : DEFAULT_SETTINGS.temperature;
  const topP =
    typeof input.topP === 'number' && Number.isFinite(input.topP)
      ? Math.max(0, Math.min(1, input.topP))
      : DEFAULT_SETTINGS.topP;
  const systemPrompt = normalizeCustomSystemPrompt(input.systemPrompt);
  const multimodalEnabled =
    typeof input.multimodalEnabled === 'boolean'
      ? input.multimodalEnabled
      : DEFAULT_SETTINGS.multimodalEnabled;
  const multimodalModelTier: 'primary' | 'fast' | 'all' =
    input.multimodalModelTier === 'primary' || input.multimodalModelTier === 'fast'
      ? input.multimodalModelTier
      : 'all';
  const thinkingEnabled =
    typeof input.thinkingEnabled === 'boolean'
      ? input.thinkingEnabled
      : DEFAULT_SETTINGS.thinkingEnabled;
  // 推理强度为任意字符串（OpenAI 兼容 reasoning_effort，第三方端点取值各异）：
  // 非空字符串原样透传，空/非法值回退默认。旧持久化值 high/max 依然有效。
  const thinkingEffort: string =
    typeof input.thinkingEffort === 'string' && input.thinkingEffort.trim()
      ? input.thinkingEffort.trim()
      : DEFAULT_SETTINGS.thinkingEffort;
  const thinkingBudgetTokens =
    typeof input.thinkingBudgetTokens === 'number' && Number.isFinite(input.thinkingBudgetTokens)
      ? Math.max(0, Math.floor(input.thinkingBudgetTokens))
      : DEFAULT_SETTINGS.thinkingBudgetTokens;
  const chatBordersEnabled =
    typeof input.chatBordersEnabled === 'boolean'
      ? input.chatBordersEnabled
      : DEFAULT_SETTINGS.chatBordersEnabled;
  const experimentalCharacters =
    typeof input.experimentalCharacters === 'boolean'
      ? input.experimentalCharacters
      : DEFAULT_SETTINGS.experimentalCharacters;
  const experimentalVoice =
    typeof input.experimentalVoice === 'boolean'
      ? input.experimentalVoice
      : DEFAULT_SETTINGS.experimentalVoice;
  const agentToolProfile =
    input.agentToolProfile === 'minimal' || input.agentToolProfile === 'default'
      ? input.agentToolProfile
      : DEFAULT_SETTINGS.agentToolProfile;
  const lang: Lang = normalizeLang(input.lang);
  const maxToolRounds =
    typeof input.maxToolRounds === 'number' && Number.isFinite(input.maxToolRounds)
      ? Math.max(1, Math.floor(input.maxToolRounds))
      : DEFAULT_SETTINGS.maxToolRounds;
  const maxContextTokens =
    typeof input.maxContextTokens === 'number' && Number.isFinite(input.maxContextTokens)
      ? Math.max(1000, Math.floor(input.maxContextTokens))
      : DEFAULT_MAX_CONTEXT_TOKENS;
  const chatRenderBatchRounds =
    typeof input.chatRenderBatchRounds === 'number' && Number.isFinite(input.chatRenderBatchRounds)
      ? Math.max(1, Math.min(50, Math.floor(input.chatRenderBatchRounds)))
      : DEFAULT_SETTINGS.chatRenderBatchRounds;
  const compactionModel: 'fast' | 'primary' =
    input.compactionModel === 'primary' ? 'primary' : 'fast';
  const compactionMaxTokens =
    typeof input.compactionMaxTokens === 'number' && Number.isFinite(input.compactionMaxTokens)
      ? Math.max(100, Math.floor(input.compactionMaxTokens))
      : DEFAULT_SETTINGS.compactionMaxTokens;
  const compactionTemperature =
    typeof input.compactionTemperature === 'number' && Number.isFinite(input.compactionTemperature)
      ? Math.max(0, Math.min(2, input.compactionTemperature))
      : DEFAULT_SETTINGS.compactionTemperature;
  const toolOutputCeilingChars =
    typeof input.toolOutputCeilingChars === 'number' && Number.isFinite(input.toolOutputCeilingChars)
      ? Math.max(1000, Math.floor(input.toolOutputCeilingChars))
      : DEFAULT_SETTINGS.toolOutputCeilingChars;
  const toolOutputInterceptChars =
    typeof input.toolOutputInterceptChars === 'number' && Number.isFinite(input.toolOutputInterceptChars)
      ? Math.max(1000, Math.min(toolOutputCeilingChars, Math.floor(input.toolOutputInterceptChars)))
      : DEFAULT_SETTINGS.toolOutputInterceptChars;
  const toolOutputOffloadChars =
    typeof input.toolOutputOffloadChars === 'number' && Number.isFinite(input.toolOutputOffloadChars)
      ? Math.max(toolOutputInterceptChars, Math.min(toolOutputCeilingChars, Math.floor(input.toolOutputOffloadChars)))
      : Math.max(toolOutputInterceptChars, DEFAULT_SETTINGS.toolOutputOffloadChars);
  const toolOutputPreviewChars =
    typeof input.toolOutputPreviewChars === 'number' && Number.isFinite(input.toolOutputPreviewChars)
      ? Math.max(100, Math.floor(input.toolOutputPreviewChars))
      : DEFAULT_SETTINGS.toolOutputPreviewChars;
  const toolOutputMiddleKeepChars =
    typeof input.toolOutputMiddleKeepChars === 'number' && Number.isFinite(input.toolOutputMiddleKeepChars)
      ? Math.max(1000, Math.min(toolOutputInterceptChars, Math.floor(input.toolOutputMiddleKeepChars)))
      : Math.min(toolOutputInterceptChars, DEFAULT_SETTINGS.toolOutputMiddleKeepChars);
  const toolContextDefaultMode: 'full' | 'summary' | 'auto' =
    input.toolContextDefaultMode === 'full' ||
    input.toolContextDefaultMode === 'summary' ||
    input.toolContextDefaultMode === 'auto'
      ? input.toolContextDefaultMode
      : DEFAULT_SETTINGS.toolContextDefaultMode;
  const toolContextOverrides: Record<string, 'full' | 'summary' | 'auto'> =
    input.toolContextOverrides && typeof input.toolContextOverrides === 'object'
      ? Object.fromEntries(
          Object.entries(input.toolContextOverrides).filter(
            ([, v]) => v === 'full' || v === 'summary' || v === 'auto'
          )
        )
      : {};
  const toolContextSummaryMaxChars =
    typeof input.toolContextSummaryMaxChars === 'number' && Number.isFinite(input.toolContextSummaryMaxChars)
      ? Math.max(100, Math.floor(input.toolContextSummaryMaxChars))
      : DEFAULT_SETTINGS.toolContextSummaryMaxChars;
  const toolContextAutoThresholdChars =
    typeof input.toolContextAutoThresholdChars === 'number' && Number.isFinite(input.toolContextAutoThresholdChars)
      ? Math.max(500, Math.floor(input.toolContextAutoThresholdChars))
      : DEFAULT_SETTINGS.toolContextAutoThresholdChars;
  const projectGraphMaxDepth =
    typeof input.projectGraphMaxDepth === 'number' && Number.isFinite(input.projectGraphMaxDepth)
      ? Math.max(0, Math.floor(input.projectGraphMaxDepth))
      : DEFAULT_SETTINGS.projectGraphMaxDepth;
  const projectGraphMaxFiles =
    typeof input.projectGraphMaxFiles === 'number' && Number.isFinite(input.projectGraphMaxFiles)
      ? Math.max(0, Math.floor(input.projectGraphMaxFiles))
      : DEFAULT_SETTINGS.projectGraphMaxFiles;
  const projectGraphMaxEdges =
    typeof input.projectGraphMaxEdges === 'number' && Number.isFinite(input.projectGraphMaxEdges)
      ? Math.max(0, Math.floor(input.projectGraphMaxEdges))
      : DEFAULT_SETTINGS.projectGraphMaxEdges;
  const projectGraphMaxSymbolsPerFile =
    typeof input.projectGraphMaxSymbolsPerFile === 'number' && Number.isFinite(input.projectGraphMaxSymbolsPerFile)
      ? Math.max(0, Math.floor(input.projectGraphMaxSymbolsPerFile))
      : DEFAULT_SETTINGS.projectGraphMaxSymbolsPerFile;
  const projectGraphMaxFileBytes =
    typeof input.projectGraphMaxFileBytes === 'number' && Number.isFinite(input.projectGraphMaxFileBytes)
      ? Math.max(0, Math.floor(input.projectGraphMaxFileBytes))
      : DEFAULT_SETTINGS.projectGraphMaxFileBytes;
  const projectGraphMaxTreeEntries =
    typeof input.projectGraphMaxTreeEntries === 'number' && Number.isFinite(input.projectGraphMaxTreeEntries)
      ? Math.max(0, Math.floor(input.projectGraphMaxTreeEntries))
      : DEFAULT_SETTINGS.projectGraphMaxTreeEntries;

  const mentorApiFormat: ApiFormat =
    input.mentorApiFormat === 'claude'
      ? 'claude'
      : input.mentorApiFormat === 'response'
      ? 'response'
      : 'openai';
  const mentorApiMode: ApiMode =
    input.mentorApiMode === 'deepseek'
      ? 'deepseek'
      : input.mentorApiMode === 'local'
      ? 'local'
      : 'custom';
  // 迁移：旧默认值为 10000，过小会导致 mentor 思考/长回复被 max_tokens 截断。
  // 持久化值恰为旧默认时升级到新默认（100k）；用户显式设置的其他值保持不变。
  const LEGACY_MENTOR_MAX_TOKENS = 10000;
  const rawMentorMaxTokens =
    typeof input.mentorMaxTokens === 'number' && Number.isFinite(input.mentorMaxTokens)
      ? Math.floor(input.mentorMaxTokens)
      : undefined;
  const mentorMaxTokens =
    rawMentorMaxTokens === undefined
      ? DEFAULT_SETTINGS.mentorMaxTokens
      : rawMentorMaxTokens === LEGACY_MENTOR_MAX_TOKENS
        ? DEFAULT_SETTINGS.mentorMaxTokens
        : Math.max(100, rawMentorMaxTokens);
  const maxMentorConsultations =
    typeof input.maxMentorConsultations === 'number' && Number.isFinite(input.maxMentorConsultations)
      ? Math.max(0, Math.floor(input.maxMentorConsultations))
      : DEFAULT_SETTINGS.maxMentorConsultations;
  const mentorThinkingEnabled =
    typeof input.mentorThinkingEnabled === 'boolean'
      ? input.mentorThinkingEnabled
      : DEFAULT_SETTINGS.mentorThinkingEnabled;
  const mentorThinkingEffort: string =
    typeof input.mentorThinkingEffort === 'string' && input.mentorThinkingEffort.trim()
      ? input.mentorThinkingEffort.trim()
      : DEFAULT_SETTINGS.mentorThinkingEffort;
  const mentorThinkingBudgetTokens =
    typeof input.mentorThinkingBudgetTokens === 'number' && Number.isFinite(input.mentorThinkingBudgetTokens)
      ? Math.max(0, Math.floor(input.mentorThinkingBudgetTokens))
      : DEFAULT_SETTINGS.mentorThinkingBudgetTokens;

  const exploreTopP =
    typeof input.exploreTopP === 'number' && Number.isFinite(input.exploreTopP)
      ? Math.max(0, Math.min(1, input.exploreTopP))
      : DEFAULT_SETTINGS.exploreTopP;
  const exploreMaxTokens =
    typeof input.exploreMaxTokens === 'number' && Number.isFinite(input.exploreMaxTokens)
      ? Math.max(100, Math.floor(input.exploreMaxTokens))
      : DEFAULT_SETTINGS.exploreMaxTokens;
  const exploreThinkingEnabled =
    typeof input.exploreThinkingEnabled === 'boolean'
      ? input.exploreThinkingEnabled
      : DEFAULT_SETTINGS.exploreThinkingEnabled;
  const exploreTemperature =
    typeof input.exploreTemperature === 'number' && Number.isFinite(input.exploreTemperature)
      ? Math.max(0, Math.min(2, input.exploreTemperature))
      : DEFAULT_SETTINGS.exploreTemperature;
  const exploreMaxToolRounds =
    typeof input.exploreMaxToolRounds === 'number' && Number.isFinite(input.exploreMaxToolRounds)
      ? Math.max(1, Math.floor(input.exploreMaxToolRounds))
      : DEFAULT_SETTINGS.exploreMaxToolRounds;
  const exploreMaxDepth =
    typeof input.exploreMaxDepth === 'number' && Number.isFinite(input.exploreMaxDepth)
      ? Math.max(1, Math.min(5, Math.floor(input.exploreMaxDepth)))
      : DEFAULT_SETTINGS.exploreMaxDepth;
  const scoutTopP =
    typeof input.scoutTopP === 'number' && Number.isFinite(input.scoutTopP)
      ? Math.max(0, Math.min(1, input.scoutTopP))
      : DEFAULT_SETTINGS.scoutTopP;
  const scoutMaxTokens =
    typeof input.scoutMaxTokens === 'number' && Number.isFinite(input.scoutMaxTokens)
      ? Math.max(100, Math.floor(input.scoutMaxTokens))
      : DEFAULT_SETTINGS.scoutMaxTokens;
  const scoutThinkingEnabled =
    typeof input.scoutThinkingEnabled === 'boolean'
      ? input.scoutThinkingEnabled
      : DEFAULT_SETTINGS.scoutThinkingEnabled;
  const scoutTemperature =
    typeof input.scoutTemperature === 'number' && Number.isFinite(input.scoutTemperature)
      ? Math.max(0, Math.min(2, input.scoutTemperature))
      : DEFAULT_SETTINGS.scoutTemperature;
  const scoutMaxToolRounds =
    typeof input.scoutMaxToolRounds === 'number' && Number.isFinite(input.scoutMaxToolRounds)
      ? Math.max(1, Math.floor(input.scoutMaxToolRounds))
      : DEFAULT_SETTINGS.scoutMaxToolRounds;
  const scoutMaxDepth =
    typeof input.scoutMaxDepth === 'number' && Number.isFinite(input.scoutMaxDepth)
      ? Math.max(1, Math.min(5, Math.floor(input.scoutMaxDepth)))
      : DEFAULT_SETTINGS.scoutMaxDepth;
  const goalMaxIterations =
    typeof input.goalMaxIterations === 'number' && Number.isFinite(input.goalMaxIterations)
      ? Math.max(1, Math.min(100, Math.floor(input.goalMaxIterations)))
      : DEFAULT_SETTINGS.goalMaxIterations;
  const goalRequireGitClean =
    typeof input.goalRequireGitClean === 'boolean'
      ? input.goalRequireGitClean
      : DEFAULT_SETTINGS.goalRequireGitClean;
  const verifierModelTier: 'fast' | 'primary' | 'mentor' =
    input.verifierModelTier === 'primary'
      ? 'primary'
      : input.verifierModelTier === 'mentor'
      ? 'mentor'
      : 'fast';
  const verifierMaxTokens =
    typeof input.verifierMaxTokens === 'number' && Number.isFinite(input.verifierMaxTokens)
      ? Math.max(100, Math.floor(input.verifierMaxTokens))
      : DEFAULT_SETTINGS.verifierMaxTokens;
  const verifierTemperature =
    typeof input.verifierTemperature === 'number' && Number.isFinite(input.verifierTemperature)
      ? Math.max(0, Math.min(2, input.verifierTemperature))
      : DEFAULT_SETTINGS.verifierTemperature;
  const appSubAgentModelTier: 'primary' | 'fast' =
    input.appSubAgentModelTier === 'fast' ? 'fast' : 'primary';
  const appSubAgentThinkingEnabled =
    typeof input.appSubAgentThinkingEnabled === 'boolean'
      ? input.appSubAgentThinkingEnabled
      : DEFAULT_SETTINGS.appSubAgentThinkingEnabled;
  const appSubAgentMaxToolRounds =
    typeof input.appSubAgentMaxToolRounds === 'number' && Number.isFinite(input.appSubAgentMaxToolRounds)
      ? Math.max(1, Math.min(200, Math.floor(input.appSubAgentMaxToolRounds)))
      : DEFAULT_SETTINGS.appSubAgentMaxToolRounds;
  const searxngEnabled =
    typeof input.searxngEnabled === 'boolean'
      ? input.searxngEnabled
      : DEFAULT_SETTINGS.searxngEnabled;
  const searxngBaseUrl =
    typeof input.searxngBaseUrl === 'string'
      ? input.searxngBaseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_SETTINGS.searxngBaseUrl;
  const searxngCategories =
    typeof input.searxngCategories === 'string' && input.searxngCategories.trim()
      ? input.searxngCategories.trim()
      : DEFAULT_SETTINGS.searxngCategories;
  const searxngTimeRange =
    typeof input.searxngTimeRange === 'string'
      ? (['', 'day', 'week', 'month', 'year'].includes(input.searxngTimeRange.trim())
          ? input.searxngTimeRange.trim()
          : DEFAULT_SETTINGS.searxngTimeRange)
      : DEFAULT_SETTINGS.searxngTimeRange;
  const searxngLanguage =
    typeof input.searxngLanguage === 'string'
      ? input.searxngLanguage.trim()
      : DEFAULT_SETTINGS.searxngLanguage;
  const searxngSafeSearch =
    typeof input.searxngSafeSearch === 'number' && [0, 1, 2].includes(input.searxngSafeSearch)
      ? input.searxngSafeSearch
      : DEFAULT_SETTINGS.searxngSafeSearch;
  const searxngEngines =
    typeof input.searxngEngines === 'string'
      ? input.searxngEngines.trim()
      : DEFAULT_SETTINGS.searxngEngines;
  const graphToolTimeoutMs =
    typeof input.graphToolTimeoutMs === 'number' && Number.isFinite(input.graphToolTimeoutMs)
      ? Math.max(30_000, Math.floor(input.graphToolTimeoutMs))
      : DEFAULT_SETTINGS.graphToolTimeoutMs;
  const toolIpcTimeoutMs =
    typeof input.toolIpcTimeoutMs === 'number' && Number.isFinite(input.toolIpcTimeoutMs)
      ? Math.max(30_000, Math.floor(input.toolIpcTimeoutMs))
      : DEFAULT_SETTINGS.toolIpcTimeoutMs;
  const streamIdleTimeoutMs =
    typeof input.streamIdleTimeoutMs === 'number' && Number.isFinite(input.streamIdleTimeoutMs)
      ? Math.max(10_000, Math.floor(input.streamIdleTimeoutMs))
      : DEFAULT_SETTINGS.streamIdleTimeoutMs;
  const browserEngine: 'embedded' | 'headless' =
    input.browserEngine === 'headless' ? 'headless' : 'embedded';
  const folderAccessYolo =
    typeof input.folderAccessYolo === 'boolean'
      ? input.folderAccessYolo
      : DEFAULT_SETTINGS.folderAccessYolo;
  const lspDisabledFamilies = normalizeLspDisabledFamilies(input.lspDisabledFamilies);
  const mcp = normalizeMcpSettings(input.mcp);

  const customThemes = normalizeCustomThemes(input.customThemes);
  const isValidThemeId = (id: unknown): id is string =>
    typeof id === 'string' && (isBuiltinThemeId(id) || customThemes[id] !== undefined);

  // 旧版单一 theme 字段（可空 = 跟随系统）→ 新浅/深双主题模型：
  // 按其 mode 落入对应槽位，并转为手动模式。
  const legacyTheme = isValidThemeId(input.theme) ? input.theme : null;
  const legacyMode = legacyTheme ? resolveTheme(legacyTheme, customThemes)?.mode ?? null : null;
  const lightTheme = isValidThemeId(input.lightTheme)
    ? input.lightTheme
    : legacyMode === 'light' && legacyTheme
      ? legacyTheme
      : DEFAULT_SETTINGS.lightTheme;
  const darkTheme = isValidThemeId(input.darkTheme)
    ? input.darkTheme
    : legacyMode === 'dark' && legacyTheme
      ? legacyTheme
      : DEFAULT_SETTINGS.darkTheme;
  // 旧字段为 null 表示"跟随系统"；未迁移过（无 theme 字段）时保持默认。
  const followSystem =
    typeof input.followSystem === 'boolean'
      ? input.followSystem
      : legacyTheme !== null || Object.prototype.hasOwnProperty.call(input, 'theme')
        ? legacyTheme === null
        : DEFAULT_SETTINGS.followSystem;
  const themeMode: 'light' | 'dark' =
    input.themeMode === 'light' || input.themeMode === 'dark'
      ? input.themeMode
      : legacyMode ?? DEFAULT_SETTINGS.themeMode;
  const accent =
    typeof input.accent === 'string' && ACCENT_PATTERN.test(input.accent.trim())
      ? input.accent.trim()
      : null;

  // Model profiles handling
  const hasExplicitProfiles = Array.isArray(input.modelProfiles) && input.modelProfiles.length > 0;
  let modelProfiles: ModelProfile[];
  if (hasExplicitProfiles) {
    const normalized = normalizeModelProfiles(input.modelProfiles!);
    modelProfiles = normalized.length > 0 ? normalized : DEFAULT_SETTINGS.modelProfiles.map(profile => ({ ...profile }));
  } else {
    modelProfiles = buildSynthesizedProfiles(input, migrated, {
      apiMode, apiFormat, thinkingEnabled, thinkingEffort, thinkingBudgetTokens,
      maxContextTokens, temperature, topP, multimodalEnabled,
    }, {
      apiFormat: mentorApiFormat, apiMode: mentorApiMode, maxTokens: mentorMaxTokens,
      thinkingEnabled: mentorThinkingEnabled, thinkingEffort: mentorThinkingEffort,
      thinkingBudgetTokens: mentorThinkingBudgetTokens,
    });
  }

  // A missing slot must never select a different account by name or list order.
  const byId = (id?: string) => typeof id === 'string' && id.trim()
    ? modelProfiles.find(profile => profile.id === id.trim())
    : undefined;
  const activePrimaryProfile = (hasExplicitProfiles ? byId(input.primaryProfileId) : undefined)
    ?? modelProfiles.find(profile => profile.apiMode === apiMode) ?? modelProfiles[0];
  const activeFastProfile = hasExplicitProfiles
    ? byId(input.fastProfileId) ?? activePrimaryProfile
    : byId('profile-fast') ?? (apiMode !== 'deepseek' && input.fastModelEnabled
      ? activePrimaryProfile : byId('profile-deepseek-fast') ?? activePrimaryProfile);
  const activeMentorProfile = hasExplicitProfiles
    ? byId(input.mentorProfileId) ?? activePrimaryProfile
    : byId('profile-mentor') ?? byId('profile-custom') ?? activePrimaryProfile;
  const primaryProfileId = activePrimaryProfile.id;
  const fastProfileId = activeFastProfile.id;
  const mentorProfileId = activeMentorProfile.id;
  const reviewEndpoint = !hasExplicitProfiles && needsEndpointReview(input, apiMode);
  const hasDefaultFast = hasExplicitProfiles ? fastProfileId !== primaryProfileId : !!activeConfig.fastModel;

  // Profiles own the persisted fields. Mirror the selected profile for older
  // readers, even when a different profile of the same mode comes first.
  if (hasExplicitProfiles) {
    for (const mode of ['deepseek', 'custom', 'local'] as const) {
      const profile = mode === activePrimaryProfile.apiMode
        ? activePrimaryProfile : modelProfiles.find(item => item.apiMode === mode);
      if (!profile) continue;
      const { apiKey, baseURL, model, maxTokens } = profile;
      migrated[mode] = {
        apiKey, baseURL, model, maxTokens,
        fastModel: activeFastProfile.apiMode === mode ? activeFastProfile.model : '',
      };
    }
  }

  const effectiveApiMode = activePrimaryProfile.apiMode;
  const effectiveApiFormat = activePrimaryProfile.apiFormat;
  const effectiveProvider = resolveProviderName(activePrimaryProfile);
  const effectiveModel = activePrimaryProfile.model;
  const maxTokens = sanitizeMaxTokens(
    hasExplicitProfiles ? activePrimaryProfile.maxTokens : activeConfig.maxTokens,
    effectiveProvider,
  );
  const effectiveFastModel = activeFastProfile.model;
  const effectiveApiKey = activePrimaryProfile.apiKey;
  const effectiveBaseURL = activePrimaryProfile.baseURL;
  const effectiveFastApiMode = activeFastProfile.apiMode;
  const effectiveFastApiFormat = activeFastProfile.apiFormat;
  const effectiveFastApiKey = activeFastProfile.apiKey;
  const effectiveFastBaseURL = activeFastProfile.baseURL;
  const effectiveExtraHeaders = activePrimaryProfile.extraHeaders;
  const effectiveThinkingEnabled = hasExplicitProfiles
    ? (activePrimaryProfile.thinkingEnabled ?? false)
    : thinkingEnabled;
  const effectiveThinkingEffort = hasExplicitProfiles
    ? (activePrimaryProfile.thinkingEffort ?? '')
    : thinkingEffort;
  const effectiveThinkingBudgetTokens = hasExplicitProfiles
    ? (activePrimaryProfile.thinkingBudgetTokens ?? 4096)
    : thinkingBudgetTokens;
  const effectiveThinkingPayload = resolveThinkingPayload(activePrimaryProfile.thinkingPayload, effectiveApiMode);

  const effectiveMentorModel = hasExplicitProfiles
    ? activeMentorProfile.model
    : (typeof input.mentorModel === 'string' ? input.mentorModel.trim() : DEFAULT_SETTINGS.mentorModel);
  const effectiveMentorBaseURL = hasExplicitProfiles
    ? activeMentorProfile.baseURL
    : (typeof input.mentorBaseURL === 'string' ? input.mentorBaseURL.trim() : DEFAULT_SETTINGS.mentorBaseURL);
  const effectiveMentorApiKey = hasExplicitProfiles
    ? activeMentorProfile.apiKey
    : (typeof input.mentorApiKey === 'string' ? input.mentorApiKey.trim() : DEFAULT_SETTINGS.mentorApiKey);
  const effectiveMentorApiFormat = hasExplicitProfiles ? activeMentorProfile.apiFormat : mentorApiFormat;
  const effectiveMentorApiMode = hasExplicitProfiles ? activeMentorProfile.apiMode : mentorApiMode;
  const effectiveMentorExtraHeaders = hasExplicitProfiles
    ? activeMentorProfile.extraHeaders
    : sanitizeExtraHeaders(input.mentorExtraHeaders);
  const effectiveMentorThinkingEnabled = hasExplicitProfiles
    ? (activeMentorProfile.thinkingEnabled ?? false)
    : mentorThinkingEnabled;
  const effectiveMentorThinkingEffort = hasExplicitProfiles
    ? (activeMentorProfile.thinkingEffort ?? '')
    : mentorThinkingEffort;
  const effectiveMentorThinkingBudgetTokens = hasExplicitProfiles
    ? (activeMentorProfile.thinkingBudgetTokens ?? 4096)
    : mentorThinkingBudgetTokens;
  const effectiveMentorThinkingPayload = hasExplicitProfiles
    ? resolveThinkingPayload(activeMentorProfile.thinkingPayload, activeMentorProfile.apiMode)
    : resolveThinkingPayload(undefined, 'custom');
  const effectiveMentorMaxTokens = hasExplicitProfiles
    ? activeMentorProfile.maxTokens
    : mentorMaxTokens;

  const effectiveTemperature =
    hasExplicitProfiles && activePrimaryProfile.temperature !== undefined
      ? activePrimaryProfile.temperature
      : temperature;
  const effectiveTopP =
    hasExplicitProfiles && activePrimaryProfile.topP !== undefined
      ? activePrimaryProfile.topP
      : topP;
  // The flat limit is editable. On disk it can lag behind a newly selected
  // profile and should only fill in a missing value.
  if (typeof input.maxContextTokens === 'number' && Number.isFinite(input.maxContextTokens) &&
      (source !== 'stored' || activePrimaryProfile.maxContextTokens === undefined)) {
    activePrimaryProfile.maxContextTokens = maxContextTokens;
  }
  const effectiveMaxContextTokens =
    hasExplicitProfiles && activePrimaryProfile.maxContextTokens !== undefined
      ? activePrimaryProfile.maxContextTokens
      : maxContextTokens;
  const effectiveMultimodalEnabled =
    hasExplicitProfiles && activePrimaryProfile.multimodalEnabled !== undefined
      ? activePrimaryProfile.multimodalEnabled
      : multimodalEnabled;

  return {
    ...DEFAULT_SETTINGS,
    ...cleanInput,
    modelProfiles,
    primaryProfileId,
    fastProfileId,
    mentorProfileId,
    apiMode: effectiveApiMode,
    apiFormat: effectiveApiFormat,
    provider: effectiveProvider,
    ...migrated,
    model: effectiveModel,
    fastModelEnabled: !reviewEndpoint && (typeof input.fastModelEnabled === 'boolean'
      ? input.fastModelEnabled
      : DEFAULT_SETTINGS.fastModelEnabled && hasDefaultFast),
    fastModel: effectiveFastModel,
    fastApiMode: effectiveFastApiMode,
    fastApiFormat: effectiveFastApiFormat,
    fastApiKey: effectiveFastApiKey,
    fastBaseURL: effectiveFastBaseURL,
    apiKey: effectiveApiKey,
    baseURL: effectiveBaseURL,
    extraHeaders: effectiveExtraHeaders,
    requestBodyOverrides: activePrimaryProfile.requestBodyOverrides,
    fastRequestBodyOverrides: activeFastProfile.requestBodyOverrides,
    mentorRequestBodyOverrides: activeMentorProfile.requestBodyOverrides,
    systemPrompt,
    thinkingEnabled: effectiveThinkingEnabled,
    thinkingEffort: effectiveThinkingEffort,
    thinkingBudgetTokens: effectiveThinkingBudgetTokens,
    thinkingPayload: effectiveThinkingPayload,
    chatBordersEnabled,
    experimentalCharacters,
    experimentalVoice,
    agentToolProfile,
    temperature: effectiveTemperature,
    topP: effectiveTopP,
    multimodalEnabled: effectiveMultimodalEnabled,
    multimodalModelTier,
    maxTokens,
    maxToolRounds,
    maxContextTokens: effectiveMaxContextTokens,
    chatRenderBatchRounds,
    compactionModel,
    compactionMaxTokens,
    compactionTemperature,
    toolOutputInterceptChars,
    toolOutputOffloadChars,
    toolOutputCeilingChars,
    toolOutputPreviewChars,
    toolOutputMiddleKeepChars,
    toolContextDefaultMode,
    toolContextOverrides,
    toolContextSummaryMaxChars,
    toolContextAutoThresholdChars,
    projectGraphMaxDepth,
    projectGraphMaxFiles,
    projectGraphMaxEdges,
    projectGraphMaxSymbolsPerFile,
    projectGraphMaxFileBytes,
    projectGraphMaxTreeEntries,
    lang,
    lightTheme,
    darkTheme,
    followSystem,
    themeMode,
    accent,
    customThemes,
    recentWorkspaces: normalizeRecentWorkspaces(input.recentWorkspaces),
    mentorEnabled:
      typeof input.mentorEnabled === 'boolean'
        ? input.mentorEnabled
        : DEFAULT_SETTINGS.mentorEnabled,
    mentorModel: effectiveMentorModel,
    mentorBaseURL: effectiveMentorBaseURL,
    mentorApiKey: effectiveMentorApiKey,
    mentorApiFormat: effectiveMentorApiFormat,
    mentorApiMode: effectiveMentorApiMode,
    mentorExtraHeaders: effectiveMentorExtraHeaders,
    mentorMaxTokens: effectiveMentorMaxTokens,
    maxMentorConsultations,
    mentorThinkingEnabled: effectiveMentorThinkingEnabled,
    mentorThinkingEffort: effectiveMentorThinkingEffort,
    mentorThinkingBudgetTokens: effectiveMentorThinkingBudgetTokens,
    mentorThinkingPayload: effectiveMentorThinkingPayload,
    explorePrompt:
      typeof input.explorePrompt === 'string' ? input.explorePrompt.trim() : '',
    scoutPrompt:
      typeof input.scoutPrompt === 'string' ? input.scoutPrompt.trim() : '',
    mentorPrompt:
      typeof input.mentorPrompt === 'string' ? input.mentorPrompt.trim() : '',
    exploreModelTier: input.exploreModelTier === 'primary' ? 'primary' : 'fast',
    scoutModelTier: input.scoutModelTier === 'primary' ? 'primary' : 'fast',
    exploreTopP,
    exploreMaxTokens,
    exploreThinkingEnabled,
    exploreTemperature,
    exploreMaxToolRounds,
    exploreMaxDepth,
    scoutTopP,
    scoutMaxTokens,
    scoutThinkingEnabled,
    scoutTemperature,
    scoutMaxToolRounds,
    scoutMaxDepth,
    goalMaxIterations,
    goalRequireGitClean,
    verifierModelTier,
    verifierMaxTokens,
    verifierTemperature,
    appSubAgentModelTier,
    appSubAgentThinkingEnabled,
    appSubAgentMaxToolRounds,
    searxngEnabled,
    searxngBaseUrl,
    searxngCategories,
    searxngTimeRange,
    searxngLanguage,
    searxngSafeSearch,
    searxngEngines,
    graphToolTimeoutMs,
    toolIpcTimeoutMs,
    streamIdleTimeoutMs,
    browserEngine,
    browserSoftwareRendering: input.browserSoftwareRendering === true,
    folderAccessYolo,
    lspDisabledFamilies,
    mcp,
  };
}

export function resolveProviderName(settings: { apiMode: ApiMode; apiFormat: ApiFormat }): ProviderName {
  if (settings.apiMode === 'deepseek') return 'deepseek';
  if (settings.apiMode === 'local') return 'openai';
  return settings.apiFormat;
}

export function resolveMultimodalEnabled(settings: Settings, currentModel: string): boolean {
  return modelSupportsVision(settings, currentModel);
}

export function getProviderLabel(settings: Settings): string {
  const lang = settings.lang || 'zh-CN';
  if (settings.apiMode === 'deepseek') return lang === 'en' ? 'DeepSeek Official' : lang === 'zh-TW' ? 'DeepSeek 官方' : 'DeepSeek 官方';
  if (settings.apiMode === 'local') return lang === 'en' ? 'Local Model' : lang === 'zh-TW' ? '本地模型' : '本地模型';
  if (settings.apiFormat === 'openai') {
    return lang === 'en' ? 'Custom OpenAI' : lang === 'zh-TW' ? '自定義 OpenAI' : '自定义 OpenAI 格式';
  }
  if (settings.apiFormat === 'response') {
    return lang === 'en' ? 'Custom Responses API' : lang === 'zh-TW' ? '自定義 Responses API' : '自定义 Responses API 格式';
  }
  return lang === 'en' ? 'Custom Claude' : lang === 'zh-TW' ? '自定義 Claude' : '自定义 Claude 格式';
}

/** A flat context limit is an explicit edit only when it is present in the patch.
 *  Carrying over the previous primary's limit would overwrite a newly selected profile. */
export function normalizeSettingsUpdate(previous: Settings, partial: Partial<Settings>): Settings {
  const next: Partial<Settings> = { ...previous, ...partial };
  if (partial.modelProfiles) {
    for (const mode of ['deepseek', 'custom', 'local'] as const) {
      if (previous.modelProfiles.some(p => p.apiMode === mode) && !partial.modelProfiles.some(p => p.apiMode === mode)) {
        next[mode] = DEFAULT_SETTINGS[mode];
      }
    }
  }
  if ((partial.modelProfiles || partial.primaryProfileId) && partial.maxContextTokens === undefined) {
    delete next.maxContextTokens;
  }
  return normalizeSettings(next);
}

export function getSettingsError(settings: Settings): string | null {
  const lang = settings.lang || 'zh-CN';
  const apiKey = settings.apiKey.trim();
  const model = settings.model.trim();
  if (settings.apiMode !== 'local' && !apiKey) {
    return lang === 'en'
      ? 'Please enter API Key in settings first'
      : lang === 'zh-TW'
      ? '請先在設置中填寫 API Key'
      : '请先在设置中填写 API Key';
  }
  if (settings.apiMode === 'custom' && !settings.baseURL.trim()) {
    return lang === 'en'
      ? 'This mode requires an API address'
      : lang === 'zh-TW'
      ? '該模式需要填寫 API 地址'
      : '该模式需要填写 API 地址';
  }
  if (!model) {
    return lang === 'en'
      ? 'Please fill in the model name'
      : lang === 'zh-TW'
      ? '請先填寫模型名稱'
      : '请先填写模型名称';
  }
  return null;
}

export function isApiConfigured(settings: Settings): boolean {
  return getSettingsError(settings) === null;
}

export function findProfileById(
  settings: { modelProfiles?: ModelProfile[] },
  profileId: string
): ModelProfile | undefined {
  return settings.modelProfiles?.find((p) => p.id === profileId);
}

export function resolvePrimaryProfile(settings: Settings): ModelProfile {
  return (
    findProfileById(settings, settings.primaryProfileId) ||
    settings.modelProfiles?.[0] ||
    DEFAULT_SETTINGS.modelProfiles[0]
  );
}

export function resolveFastProfile(settings: Settings): ModelProfile {
  return (
    findProfileById(settings, settings.fastProfileId) ||
    resolvePrimaryProfile(settings)
  );
}

export function resolveMentorProfile(settings: Settings): ModelProfile {
  return (
    findProfileById(settings, settings.mentorProfileId) ||
    resolvePrimaryProfile(settings)
  );
}

