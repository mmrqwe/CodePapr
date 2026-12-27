/**
 * CodePapr API: LLM 提供商适配 + 请求/响应处理
 */

// Providers
export { allowsOpenAIProfileSampling, officialOpenAIThinkingOptions } from './providers/officialApi';
export {
  BaseLLMProvider, ProviderRequestError, setGlobalFetchFn, getGlobalFetchFn, mergeExtraHeaders,
  DEFAULT_REQUEST_TIMEOUT_MS, defaultRequestRetryDelayMs, MAX_REQUEST_RETRY_DELAY_MS,
} from './providers/ILLMProvider';
export { isRequestBodyOverrideField, normalizeRequestBodyOverrides } from './providers/requestBodyOverrides';
export type { ProviderConfig } from './providers/ILLMProvider';
export { connectionAddress, connectionErrorText, type ConnectionProfile } from './providers/connectionPrivacy';
export { DeepSeekProvider } from './providers/DeepSeekProvider';
export { OpenAIProvider } from './providers/OpenAIProvider';
export { OpenAIMediaProvider, OPENAI_MEDIA_MODELS } from './media/OpenAIMediaProvider';
export type { OpenAIMediaProviderOptions } from './media/OpenAIMediaProvider';
export type { MediaProvider } from './media/MediaProvider';
export { ResponseProvider } from './providers/ResponseProvider';
export {
  CODEPAPR_OPENCODE_USER_AGENT,
  applyOpencodeGatewayHeaders,
  isOpencodeGatewayBase,
  resolveOpencodeSessionId,
} from './providers/opencodeGateway';
export {
  ClaudeProvider, CLAUDE_ADAPTIVE_EFFORTS, CLAUDE_THINKING_BUDGET_TOKENS,
  claudeProfileOptions, usesClaudeAdaptiveThinking,
} from './providers/ClaudeProvider';
export { LocalProvider, DEFAULT_LOCAL_BASE_URL } from './providers/LocalProvider';
export {
  ANTHROPIC_API_VERSION,
  LIST_MODELS_TIMEOUT_MS,
  ListModelsError,
  isListModelsError,
  listModels,
  parseModelCatalog,
} from './providers/listModels';
export type { ListModelsAuth, ListModelsErrorKind } from './providers/listModels';
export {
  buildOpenAIImageContent,
  buildClaudeImageContent,
} from './providers/imageContent';
export {
  DEFAULT_STREAM_MAX_RETRIES,
  DEFAULT_STREAM_RETRY_DELAYS_MS,
  defaultStreamRetryDelayMs,
  StreamIdleTimeoutError,
} from './providers/streaming';
export {
  LEGACY_REASONING_PLACEHOLDER,
  REASONING_PLACEHOLDER_FALLBACK,
  isLegacyReasoningPlaceholder,
  isReasoningPlaceholderEcho,
  stripReasoningPlaceholderEchoes,
} from './providers/reasoningRoundTrip';

// Request / Response
export { RequestBuilder } from './request/RequestBuilder';
// stripConsumedImages 的权威实现已下沉到 core/context/wireShape（Agent 的预算
// 估算与请求构造必须共用同一套「上线口径」规则），此处保持再导出兼容既有调用方。
export { stripConsumedImages } from '@codepapr/core';
export { CacheValidator } from './response/CacheValidator';
export {
  DEFAULT_MAX_TOKENS,
  DEEPSEEK_MAX_TOKENS,
  DEEPSEEK_DEFAULT_MAX_TOKENS,
  DEFAULT_MAX_CONTEXT_TOKENS,
  DEEPSEEK_DEFAULT_MAX_CONTEXT_TOKENS,
  getProviderMaxTokensLimit,
  getProviderContextLimit,
  CONTEXT_LIMITS,
  sanitizeMaxTokens,
} from './tokenLimits';
export {
  resolveRequestThinkingPayload,
  shouldSendReasoningEffort,
  shouldSendThinkingType,
} from './providers/thinkingPayload';

// Re-export types
export * from '@codepapr/types';
