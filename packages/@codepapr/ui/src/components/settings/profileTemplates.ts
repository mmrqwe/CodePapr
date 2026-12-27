import { DEFAULT_LOCAL_BASE_URL, DEEPSEEK_DEFAULT_MAX_TOKENS, DEFAULT_MAX_CONTEXT_TOKENS, DEFAULT_MAX_TOKENS } from '@codepapr/api';
import type { Lang, ModelProfile } from '../../store/agentStore';
import { getTranslation } from '../../utils/i18n';

type ProfileTemplate = Pick<ModelProfile, 'apiMode' | 'apiFormat' | 'model' | 'baseURL' | 'name'> &
  Partial<Pick<ModelProfile, 'thinkingBudgetTokens' | 'thinkingPayload' | 'thinkingEnabled' | 'thinkingEffort' |
    'multimodalEnabled'>>;

function template(label: string, values: ProfileTemplate) {
  return {
    label,
    fields: {
      ...values,
      maxTokens: values.apiMode === 'deepseek' ? DEEPSEEK_DEFAULT_MAX_TOKENS : DEFAULT_MAX_TOKENS,
      maxContextTokens: DEFAULT_MAX_CONTEXT_TOKENS,
      temperature: 0.7,
      topP: 0.9,
    } satisfies Partial<ModelProfile>,
  };
}

function openAI(display: string, model: string) {
  return template('OpenAI (' + display + ' · Responses)', {
    name: 'OpenAI ' + display, apiMode: 'custom', apiFormat: 'response',
    baseURL: 'https://api.openai.com/v1', model,
    multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'medium', thinkingPayload: 'both',
  });
}

export function profileTemplates(currentLang: Lang) {
  const deepseek = getTranslation(currentLang).deepseekOfficial;
  const ark = currentLang === 'en' ? 'Volcengine Ark' : '火山方舟';
  return [
    template(deepseek + ' (Pro)', {
      name: deepseek, apiMode: 'deepseek', apiFormat: 'openai',
      baseURL: '', model: 'deepseek-v4-pro',
      multimodalEnabled: false, thinkingEnabled: true, thinkingEffort: 'max', thinkingPayload: 'thinking',
    }),
    template(currentLang === 'en' ? 'DeepSeek Flash (Fast)' : 'DeepSeek Flash (快速)', {
      name: 'DeepSeek Flash', apiMode: 'deepseek', apiFormat: 'openai',
      baseURL: '', model: 'deepseek-flash',
      multimodalEnabled: false, thinkingEnabled: false, thinkingEffort: '', thinkingPayload: 'thinking',
    }),
    template('OpenCode Go (Kimi K3)', {
      name: 'OpenCode Go · Kimi K3', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://opencode.ai/zen/go/v1', model: 'kimi-k3',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'max', thinkingPayload: 'reasoning',
    }),
    template('OpenCode Go (GPT 5.6 Luna)', {
      name: 'OpenCode Go · GPT 5.6 Luna', apiMode: 'custom', apiFormat: 'response',
      baseURL: 'https://opencode.ai/zen/go/v1', model: 'gpt-5.6-luna',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'medium', thinkingPayload: 'both',
    }),
    template('OpenCode Go (MiniMax M3)', {
      name: 'OpenCode Go · MiniMax M3', apiMode: 'custom', apiFormat: 'claude',
      baseURL: 'https://opencode.ai/zen/go/v1', model: 'minimax-m3',
      multimodalEnabled: false, thinkingEnabled: true, thinkingBudgetTokens: 4096,
    }),
    template('OpenRouter (Claude Opus 5)', {
      name: 'OpenRouter Claude Opus 5', apiMode: 'custom', apiFormat: 'claude',
      baseURL: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-opus-5',
      multimodalEnabled: true, thinkingEnabled: true, thinkingBudgetTokens: 4096,
    }),
    template('SiliconFlow (DeepSeek V4 Pro)', {
      name: 'SiliconFlow V4 Pro', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V4-Pro',
      multimodalEnabled: false, thinkingEnabled: true, thinkingEffort: 'max', thinkingPayload: 'reasoning',
    }),
    openAI('GPT-6.3 Astra', 'gpt-6.3-astra'),
    openAI('GPT-6 Luna', 'gpt-6-luna'),
    openAI('GPT-5.6 Luna', 'gpt-5.6-luna'),
    template(ark + ' (Doubao Seed 2.1 Pro · Responses)', {
      name: ark + ' Doubao Seed 2.1 Pro', apiMode: 'custom', apiFormat: 'response',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3', model: 'doubao-seed-2-1-pro-260628',
      multimodalEnabled: true, thinkingEnabled: false, thinkingPayload: 'both',
    }),
    template(currentLang === 'en' ? 'Gemini Official (3.8 Flash)' : 'Gemini 官方 (3.8 Flash)', {
      name: 'Gemini 3.8 Flash', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'medium', thinkingPayload: 'reasoning',
    }),
    template(currentLang === 'en' ? 'xAI Grok Official (4.6)' : 'xAI Grok 官方 (4.6)', {
      name: 'xAI Grok 4.6', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://api.x.ai/v1', model: 'grok-4.6',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'high', thinkingPayload: 'reasoning',
    }),
    template(currentLang === 'en' ? 'Moonshot Kimi Official (kimi-k3)' : 'Kimi 官方 (kimi-k3)', {
      name: 'Kimi K3', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://api.moonshot.cn/v1', model: 'kimi-k3',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'max', thinkingPayload: 'reasoning',
    }),
    template(currentLang === 'en' ? 'Z.ai GLM Official (glm-5.3)' : 'GLM 官方 (glm-5.3)', {
      name: 'Z.ai GLM 5.3', apiMode: 'custom', apiFormat: 'openai',
      baseURL: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-5.3',
      multimodalEnabled: true, thinkingEnabled: true, thinkingEffort: 'max', thinkingPayload: 'both',
    }),
    template(currentLang === 'en' ? 'Local Model (Ollama / LM Studio)' : '本地模型 (Ollama / LM Studio)', {
      name: currentLang === 'en' ? 'Local Ollama' : '本地 Ollama', apiMode: 'local', apiFormat: 'openai',
      baseURL: DEFAULT_LOCAL_BASE_URL, model: 'local-model',
      multimodalEnabled: false, thinkingEnabled: false, thinkingPayload: 'reasoning',
    }),
  ];
}
