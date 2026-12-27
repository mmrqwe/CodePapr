import type { ApiFormat, ApiMode, Lang, Settings } from '../../store/agentStore';
import type { SettingsTab } from './types';

export const MODEL_PRESETS: Record<ApiMode | ApiFormat, string[]> = {
  deepseek: ['deepseek-v4-pro', 'deepseek-flash'],
  openai: ['gpt-5.6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.3-codex', 'gemini-3.8-flash', 'grok-4.6', 'kimi-k3', 'glm-5.3'],
  response: ['gpt-5.6-luna', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-astra', 'doubao-seed-2-1-pro-260628', 'doubao-seed-evolving', 'deepseek-v4-pro'],
  claude: ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-4-5', 'anthropic/claude-opus-5', 'minimax-m3'],
  custom: [],
  local: ['local-model', 'qwen2.5-coder', 'llama3.1'],
};

export const LOCAL_URL_PLACEHOLDER = 'http://127.0.0.1:8080/v1 (llama.cpp / Ollama / LM Studio)';

export const CUSTOM_URL_PLACEHOLDERS: Record<Lang, Record<ApiFormat, string>> = {
  en: {
    openai: 'https://api.openai.com/v1 or a compatible /v1 endpoint (Gemini, xAI, Kimi, GLM, OpenCode)',
    response: 'https://api.openai.com/v1, Volcengine Ark /api/v3 or OpenCode /zen/go/v1',
    claude: 'https://api.anthropic.com/v1 or a Claude Messages endpoint',
  },
  'zh-CN': {
    openai: 'https://api.openai.com/v1 或兼容服务 /v1（Gemini / xAI / Kimi / GLM / OpenCode 等）',
    response: 'https://api.openai.com/v1、火山方舟 /api/v3 或 OpenCode /zen/go/v1',
    claude: 'https://api.anthropic.com/v1 或兼容 Claude Messages API',
  },
  'zh-TW': {
    openai: 'https://api.openai.com/v1 或相容服務 /v1（Gemini / xAI / Kimi / GLM / OpenCode 等）',
    response: 'https://api.openai.com/v1、火山方舟 /api/v3 或 OpenCode /zen/go/v1',
    claude: 'https://api.anthropic.com/v1 或相容 Claude Messages API',
  },
};

/** 思考强度预设值（并集）：OpenAI 兼容生态（reasoning_effort）的常见取值。
 *  第三方端点（DeepSeek 中转 = high/max，Qwen = xhigh/medium/low 等）可能
 *  只接受子集，也允许自定义任意字符串（THINKING_EFFORT_CUSTOM）。 */
export const THINKING_EFFORT_PRESETS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/** 下拉里的「自定义」选项哨兵值：选中后展开手输框。 */
export const THINKING_EFFORT_CUSTOM = '__custom__';

// 重置角色分配与行为选项，不删除用户创建的模型配置或其中的凭据。
export function tabResetKeys(_apiMode?: ApiMode): Record<SettingsTab, (keyof Settings)[]> {
  return {
    general: ['lang', 'agentToolProfile', 'experimentalCharacters', 'experimentalVoice'],
    appearance: ['lightTheme', 'darkTheme', 'followSystem', 'chatBordersEnabled', 'chatRenderBatchRounds', 'accent'],
    llm: ['primaryProfileId', 'fastProfileId', 'mentorProfileId', 'fastModelEnabled', 'mentorEnabled', 'maxToolRounds'],
    search: ['searxngEnabled', 'searxngBaseUrl', 'searxngCategories', 'searxngTimeRange', 'searxngLanguage', 'searxngSafeSearch'],
    mcp: [], // 独立处理公共选项，保留服务列表和凭据。
    mentor: ['maxMentorConsultations', 'explorePrompt', 'scoutPrompt', 'mentorPrompt', 'exploreModelTier', 'scoutModelTier', 'exploreTemperature', 'exploreMaxToolRounds', 'exploreMaxTokens', 'exploreTopP', 'exploreMaxDepth', 'exploreThinkingEnabled', 'scoutTemperature', 'scoutMaxToolRounds', 'scoutMaxTokens', 'scoutTopP', 'scoutMaxDepth', 'scoutThinkingEnabled'],
    advanced: ['compactionModel', 'compactionMaxTokens', 'compactionTemperature', 'goalMaxIterations', 'goalRequireGitClean', 'verifierModelTier', 'verifierMaxTokens', 'verifierTemperature', 'projectGraphMaxDepth', 'projectGraphMaxFiles', 'projectGraphMaxEdges', 'projectGraphMaxSymbolsPerFile', 'projectGraphMaxFileBytes', 'projectGraphMaxTreeEntries', 'streamIdleTimeoutMs', 'browserEngine', 'browserSoftwareRendering', 'folderAccessYolo'],
    lsp: ['lspDisabledFamilies'],
    app: [],
  };
}
