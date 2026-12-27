import { buildThinking } from '@codepapr/core';
import type { ILLMProvider } from '@codepapr/api';
import type { Lang, ModelProfile, ProviderName, ThinkingPayload } from '../../store/agentStore';
import { buildProviderForProfile } from '../../store/internals/providerFactory';
import { resolveProviderName, resolveThinkingPayload } from '../../store/internals/settingsNormalizer';

export interface ConnectionTestOptions {
  model: string;
  providerName: ProviderName;
  thinkingEnabled: boolean;
  reasoningEffort: string;
  thinkingBudgetTokens: number;
  thinkingPayload?: ThinkingPayload;
  signal?: AbortSignal;
}

/** 连接测试的最低 maxTokens：必须 >1024，否则 Claude 格式的 thinking 预算
 *  无法满足「budget ≥1024 且 < max_tokens」硬约束而被降级省略，
 *  测试就验证不到思考强度了。 */
export const CONNECTION_TEST_MAX_TOKENS = 4096;

/** Use the exact same profile (including custom headers and body) for both
 *  the editor's draft and the role or profile selected in the settings panel. */
export function testProfileConnection(
  profile: ModelProfile, lang: Lang, signal: AbortSignal, streamIdleTimeoutMs?: number,
) {
  const tr = (zh: string, tw: string, en: string) => lang === 'en' ? en : lang === 'zh-TW' ? tw : zh;
  if (!profile.model.trim()) throw new Error(tr('请先填写模型名称', '請先填寫模型名稱', 'Please fill in the model name first'));
  if (profile.apiMode === 'custom' && !profile.baseURL.trim()) {
    throw new Error(tr('请先填写 API 地址', '請先填寫 API 地址', 'Please fill in the API address first'));
  }
  if (profile.apiMode !== 'local' && !profile.apiKey.trim()) {
    throw new Error(tr('请先填写 API Key', '請先填寫 API Key', 'Please fill in the API Key first'));
  }

  return runConnectionTest(buildProviderForProfile(profile, streamIdleTimeoutMs), {
    model: profile.model.trim(),
    providerName: resolveProviderName(profile),
    thinkingEnabled: profile.thinkingEnabled ?? false,
    reasoningEffort: profile.thinkingEffort ?? '',
    thinkingBudgetTokens: profile.thinkingBudgetTokens ?? 4096,
    thinkingPayload: resolveThinkingPayload(profile.thinkingPayload, profile.apiMode),
    signal,
  });
}

/**
 * 以与主代理一致的参数语义（buildThinking）发一条极简聊天请求，
 * 验证 key/URL/模型/思考强度整条链路。失败时抛出带可读信息的错误。
 */
export async function runConnectionTest(
  provider: ILLMProvider,
  options: ConnectionTestOptions,
): Promise<void> {
  const thinking = buildThinking(
    {
      thinkingEnabled: options.thinkingEnabled,
      reasoningEffort: options.reasoningEffort,
      thinkingBudgetTokens: options.thinkingBudgetTokens,
      thinkingPayload: options.thinkingPayload,
    },
    options.providerName,
  );

  await provider.chat(
    {
      model: options.model,
      messages: [
        { id: 'connection-test', role: 'user', content: 'Hi', timestamp: Date.now() },
      ],
      maxTokens: CONNECTION_TEST_MAX_TOKENS,
      temperature: 0.3,
      topP: 0.9,
      ...(thinking ? { thinking } : {}),
    },
    options.signal,
  );
}
