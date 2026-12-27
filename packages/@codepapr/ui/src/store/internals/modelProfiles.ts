import {
  DEFAULT_MAX_TOKENS, DEEPSEEK_DEFAULT_MAX_TOKENS, normalizeRequestBodyOverrides,
} from '@codepapr/api';
import type { ThinkingPayload } from '@codepapr/types';
import { DEFAULT_MODEL_PROFILES } from './defaults';
import type { ApiMode, ApiFormat, ModelProfile } from './types';

export function resolveThinkingPayload(
  raw: unknown,
  apiMode: ApiMode,
): ThinkingPayload {
  if (raw === 'reasoning' || raw === 'thinking' || raw === 'both') {
    return raw;
  }
  return apiMode === 'deepseek' ? 'thinking' : 'reasoning';
}

/** 额外请求头清洗：仅保留非空字符串键值；剥离传输层保留头（凭证/Content-Type
 *  类，覆盖它们要么是错的要么是无效的）。
 *  x-opencode-* / User-Agent 不在存储保留之列：直连 opencode.ai 时内置头已
 *  存在，运行时合并天然不会覆盖；而经由自定义域名反代 OpenCode Go 网关时，
 *  用户恰恰需要手动携带这些头（域名门控识别不到）。 */
const RESERVED_HEADER_NAMES = /^(authorization|proxy-authorization|content-type|content-length|host|connection)$/i;

export function isReservedHeaderName(key: string): boolean {
  return RESERVED_HEADER_NAMES.test(key.trim());
}

export function sanitizeExtraHeaders(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    const key = rawKey.trim();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!key || !value || RESERVED_HEADER_NAMES.test(key)) {
      continue;
    }
    result[key] = value;
    if (Object.keys(result).length >= 20) {
      break;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function normalizeModelProfile(input: unknown): ModelProfile | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  const obj = input as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Unnamed Profile';
  const apiMode: ApiMode =
    obj.apiMode === 'deepseek' || obj.apiMode === 'custom' || obj.apiMode === 'local'
      ? obj.apiMode
      : 'custom';
  const apiFormat: ApiFormat =
    obj.apiFormat === 'claude' ? 'claude' : obj.apiFormat === 'response' ? 'response' : 'openai';
  const baseURL = typeof obj.baseURL === 'string' ? obj.baseURL.trim() : '';
  const apiKey = typeof obj.apiKey === 'string' ? obj.apiKey.trim() : '';
  const model = typeof obj.model === 'string' ? obj.model.trim() : '';
  const maxTokens =
    typeof obj.maxTokens === 'number' && Number.isFinite(obj.maxTokens)
      ? Math.max(100, Math.floor(obj.maxTokens))
      : (apiMode === 'deepseek' ? DEEPSEEK_DEFAULT_MAX_TOKENS : DEFAULT_MAX_TOKENS);
  const maxContextTokens =
    typeof obj.maxContextTokens === 'number' && Number.isFinite(obj.maxContextTokens)
      ? Math.max(1000, Math.floor(obj.maxContextTokens))
      : undefined;
  const thinkingEnabled = typeof obj.thinkingEnabled === 'boolean' ? obj.thinkingEnabled : false;
  const thinkingEffort = typeof obj.thinkingEffort === 'string' ? obj.thinkingEffort.trim() : '';
  const thinkingBudgetTokens =
    typeof obj.thinkingBudgetTokens === 'number' && Number.isFinite(obj.thinkingBudgetTokens)
      ? Math.max(0, Math.floor(obj.thinkingBudgetTokens))
      : 4096;
  const thinkingPayload = resolveThinkingPayload(obj.thinkingPayload, apiMode);
  const temperature =
    typeof obj.temperature === 'number' && Number.isFinite(obj.temperature)
      ? Math.max(0, Math.min(2, obj.temperature))
      : undefined;
  const topP =
    typeof obj.topP === 'number' && Number.isFinite(obj.topP)
      ? Math.max(0, Math.min(1, obj.topP))
      : undefined;
  const multimodalEnabled =
    typeof obj.multimodalEnabled === 'boolean'
      ? obj.multimodalEnabled
      : undefined;
  const extraHeaders = sanitizeExtraHeaders(obj.extraHeaders);
  const requestBodyOverrides = normalizeRequestBodyOverrides(obj.requestBodyOverrides);

  return {
    id,
    name,
    apiMode,
    apiFormat,
    baseURL,
    apiKey,
    model,
    maxTokens,
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    thinkingEnabled,
    thinkingEffort,
    thinkingBudgetTokens,
    thinkingPayload,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(topP !== undefined ? { topP } : {}),
    ...(multimodalEnabled !== undefined ? { multimodalEnabled } : {}),
    ...(extraHeaders !== undefined ? { extraHeaders } : {}),
    ...(requestBodyOverrides !== undefined ? { requestBodyOverrides } : {}),
  };
}

export function createDefaultProfile(
  name: string = '新建模型配置',
  apiMode: ApiMode = 'custom'
): ModelProfile {
  const id = `profile-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const template = DEFAULT_MODEL_PROFILES.find(profile => profile.apiMode === apiMode)!;
  const fallback = apiMode === 'custom' ? '自定义模型' : apiMode === 'local' ? '本地模型' : 'DeepSeek 官方';
  return { ...template, id, name: name || fallback };
}

/** Match db::normalize_model_profile_ids for imports and older hosts. Reserve
 * all original IDs before assigning any, so role references stay attached. */
export function normalizeModelProfiles(profiles: readonly ModelProfile[]): ModelProfile[] {
  const reserved = new Set(profiles.map(item => typeof item?.id === 'string' ? item.id.trim() : ''));
  const seen = new Set<string>();
  const normalized: ModelProfile[] = [];
  profiles.forEach((item, index) => {
    const profile = normalizeModelProfile(item);
    if (!profile) return;
    if (!profile.id || seen.has(profile.id)) {
      const base = 'profile-' + (index + 1);
      let id = base;
      for (let suffix = 2; reserved.has(id); suffix++) id = base + '-' + suffix;
      reserved.add(id);
      profile.id = id;
    }
    seen.add(profile.id);
    normalized.push(profile);
  });
  return normalized;
}
