/**
 * agentConfig: 声明式自定义 Agent / 子代理定义解析（纯逻辑）
 *
 * 约定：在项目 `.CodePapr/agents/<name>.md` 中用 YAML frontmatter + Markdown 正文定义子代理。
 * frontmatter 支持的字段：
 *   description: 简短描述（必填，用于 task 工具向主模型说明用途）
 *   mode: primary | subagent | all（默认 subagent）
 *   model: 覆盖默认模型（可选）
 *   temperature: 数字（可选）
 *   tools: 形如 `工具名: true/false` 的多行清单（可选；缺省表示继承全部工具）
 * 正文即子代理的系统提示词。
 */

import type { IToolDefinition } from '@codepapr/types';
import { FRONTMATTER_PATTERN, stripQuotes } from './frontmatter';
import type { PromptMode } from './promptSystem';

export const SUBAGENT_DEFAULT_MAX_TOOL_ROUNDS = 50;
export const SUBAGENT_MAX_DEPTH = 2;

export type AgentMode = 'primary' | 'subagent' | 'all';

export interface AgentDefinition {
  name: string;
  description: string | Record<string, string>;
  mode: AgentMode;
  model?: string;
  temperature?: number;
  /** 工具开关映射；undefined 表示继承全部工具 */
  tools?: Record<string, boolean>;
  /** 子代理系统提示词正文，支持多语言 Record 或单语言字符串 */
  prompt: string | Record<string, string>;
  /** 内部 agent 标记：不暴露给主 Agent 的 task 工具（如 verifier 仅供 GoalRunner 内部使用） */
  internal?: boolean;
}

/** 根据语言解析子代理 prompt，优先匹配指定语言，回退到 zh-CN */
export function resolveAgentPrompt(definition: AgentDefinition, lang?: string): string {
  if (typeof definition.prompt === 'string') return definition.prompt;
  const key = lang === 'zh-TW' || lang === 'en' ? lang : 'zh-CN';
  return definition.prompt[key] ?? definition.prompt['zh-CN'] ?? '';
}

/** 根据语言解析子代理 description，优先匹配指定语言，回退到 zh-CN */
export function resolveAgentDescription(definition: AgentDefinition, lang?: string): string {
  if (typeof definition.description === 'string') return definition.description;
  const key = lang === 'zh-TW' || lang === 'en' ? lang : 'zh-CN';
  return definition.description[key] ?? definition.description['zh-CN'] ?? '';
}

interface Frontmatter {
  fields: Record<string, string>;
  toolEntries: Record<string, boolean>;
  body: string;
  hasFrontmatter: boolean;
  /** frontmatter 是否出现过 `tools` 键（空块与内联都算出现）。 */
  toolsKeyPresent: boolean;
}

function parseToolFlag(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized !== 'false' && normalized !== 'off' && normalized !== 'no';
}

/** 解析 `tools: read, grep` / `tools: read grep` / `tools: [read, grep]` 内联白名单。 */
function parseInlineToolList(raw: string): Record<string, boolean> {
  const stripped = stripQuotes(raw).replace(/^\[/, '').replace(/\]$/, '').trim();
  const entries: Record<string, boolean> = {};
  if (!stripped) {
    return entries;
  }
  for (const part of stripped.split(/[,\s]+/)) {
    const token = part.trim();
    if (!token) {
      continue;
    }
    const sep = token.indexOf(':');
    if (sep > 0) {
      const key = token.slice(0, sep).trim();
      if (key) {
        entries[key] = parseToolFlag(token.slice(sep + 1));
      }
      continue;
    }
    entries[token] = true;
  }
  return entries;
}

function parseFrontmatter(raw: string): Frontmatter {
  const match = raw.match(FRONTMATTER_PATTERN);
  if (!match) {
    return {
      fields: {},
      toolEntries: {},
      body: raw.trim(),
      hasFrontmatter: false,
      toolsKeyPresent: false,
    };
  }

  const [, header, body] = match;
  const fields: Record<string, string> = {};
  const toolEntries: Record<string, boolean> = {};
  let inToolsBlock = false;
  let toolsKeyPresent = false;

  for (const rawLine of header.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) {
      continue;
    }

    // tools 块内的缩进项：`  name: true`
    if (inToolsBlock && /^\s+\S/.test(rawLine)) {
      const entry = line.trim();
      const sep = entry.indexOf(':');
      if (sep > 0) {
        const key = entry.slice(0, sep).trim();
        const value = entry.slice(sep + 1).trim().toLowerCase();
        toolEntries[key] = parseToolFlag(value);
      } else if (entry) {
        toolEntries[entry] = true;
      }
      continue;
    }

    inToolsBlock = false;
    const sep = line.indexOf(':');
    if (sep <= 0) {
      continue;
    }
    const key = line.slice(0, sep).trim();
    const value = line.slice(sep + 1).trim();
    if (key === 'tools') {
      toolsKeyPresent = true;
      if (!value) {
        inToolsBlock = true;
        continue;
      }
      Object.assign(toolEntries, parseInlineToolList(value));
      continue;
    }
    fields[key] = stripQuotes(value);
  }

  return { fields, toolEntries, body: body.trim(), hasFrontmatter: true, toolsKeyPresent };
}

function normalizeMode(value: string | undefined): AgentMode {
  if (value === 'primary' || value === 'all') {
    return value;
  }
  return 'subagent';
}

/** 解析单个 agent markdown 定义；name 通常取自文件名（不含扩展名）。 */
export function parseAgentMarkdown(name: string, raw: string): AgentDefinition {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new Error('agent 名称不能为空');
  }

  const { fields, toolEntries, body, toolsKeyPresent } = parseFrontmatter(raw);
  const temperature = fields.temperature ? Number(fields.temperature) : undefined;

  // tools 三种状态：
  // - 无 frontmatter / 有 frontmatter 但未声明 tools: undefined（继承全部工具）
  // - 显式声明 tools 但无条目（空块或空内联）: {}（禁用所有工具）
  // - 声明 tools 且有键值: { ... }（白名单模式）
  let tools: Record<string, boolean> | undefined;
  if (toolsKeyPresent) {
    tools = toolEntries;
  }

  return {
    name: trimmedName,
    description: fields.description?.trim() || `自定义子代理 ${trimmedName}`,
    mode: normalizeMode(fields.mode),
    model: fields.model?.trim() || undefined,
    temperature:
      typeof temperature === 'number' && Number.isFinite(temperature) ? temperature : undefined,
    tools,
    prompt: body,
  };
}

export const DESKTOP_CONTROL_TOOL_NAME = 'computer_use';

/**
 * 根据 agent 的工具开关过滤可用工具集合。
 * - 未声明 tools (undefined)：继承所有可委派的工具
 * - 声明了 tools 为空对象 {}：返回空工具列表（显式禁用）
 * - 声明了 tools 且有键值：仅保留显式置为 true 的工具（白名单模式）
 */
export function filterToolsForAgent(
  all: IToolDefinition[],
  tools?: Record<string, boolean>
): IToolDefinition[] {
  // 桌面控制授权仅用于当前主会话。
  if (tools === undefined) {
    return all.filter((tool) => tool.name !== DESKTOP_CONTROL_TOOL_NAME);
  }
  // 空对象 {} = 显式声明无工具
  if (Object.keys(tools).length === 0) {
    return [];
  }
  // 有键值 = 白名单模式
  return all.filter((tool) => tool.name !== DESKTOP_CONTROL_TOOL_NAME && tools[tool.name] === true);
}

export const MAX_CUSTOM_PROMPT_LENGTH = 32000;

/** 可通过 task 工具委派的 agent：排除 internal 与 mode: primary。 */
export function listDelegableAgents(agents: AgentDefinition[]): AgentDefinition[] {
  return agents.filter((agent) => !agent.internal && agent.mode !== 'primary');
}

export function buildTaskToolDefinition(agents: AgentDefinition[], lang?: string): IToolDefinition | null {
  const visibleAgents = listDelegableAgents(agents);
  if (visibleAgents.length === 0) {
    return null;
  }

  const names = visibleAgents.map((agent) => `${agent.name}（${resolveAgentDescription(agent, lang)}）`).join('；');
  const isEn = lang === 'en';
  return {
    name: 'task',
    description: isEn
      ? `Delegate a subtask to a declared sub-agent and return the result. Independent task calls in the same reply run in parallel. Available sub-agents: ${names}.`
      : `把一个子任务委派给声明式子代理执行并返回结果。同一条回复里相互独立的 task 调用会并行执行。可用子代理：${names}。`,
    parameters: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: isEn ? 'Sub-agent name.' : '子代理名称。' },
        prompt: { type: 'string', description: isEn ? 'Task description for the sub-agent.' : '交给子代理执行的任务描述。' },
      },
      required: ['agent', 'prompt'],
    },
  };
}

export const EXECUTION_HEAVY_PATTERNS = [
  /\b(fix|implement|build|run|test|debug|refactor|edit|write|create|delete|rename|new|optimize)\b/i,
  /(修复|修復|实现|實現|修改|重构|重構|构建|構建|运行|運行|测试|測試|调试|調試|写入|创建|建立|删除|刪除|重命名|优化|優化)/,
  /(文件|代[码碼]|命令|终端|終端|lint|compile|cargo|npm|pnpm|yarn|monaco|tauri)/i,
];

export function isExecutionHeavyTask(input: string): boolean {
  const normalized = input.trim();
  if (!normalized) {
    return false;
  }
  return EXECUTION_HEAVY_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function sanitizeAgentPrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (trimmed.length > MAX_CUSTOM_PROMPT_LENGTH) {
    return trimmed.slice(0, MAX_CUSTOM_PROMPT_LENGTH);
  }
  return trimmed;
}

export function mergeAgentDefinitions(builtin: AgentDefinition[], loaded: AgentDefinition[]): AgentDefinition[] {
  const map = new Map<string, AgentDefinition>();
  for (const def of builtin) map.set(def.name, structuredClone(def));
  for (const def of loaded) map.set(def.name, def);
  return [...map.values()];
}

/**
 * 会变更项目或外部状态的工具。ask 模式（只读）会在注册层屏蔽这些工具，
 * 既不下发给模型，也不注册 handler（硬拦截）。
 * plan 模式虽有"先确认再实施"的工作流，但工具层面拥有完整变更能力。
 * 注：git 含读子命令但整体可变更仓库，归入变更类。
 */
export const MUTATING_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'patch',
  'lsp_edit',
  'bash',
  'git',
  DESKTOP_CONTROL_TOOL_NAME,
  // webfetch(save:true) 经分发器落到 web_download_file：写盘操作，ask 只读必须硬拦。
  'web_download_file',
  'app_render',
  'app_start',
  'app_stop',
  'app_delete',
  // 向 .papr 应用/插件推送内容（写 app db）：ask 只读模式屏蔽。
  'app_publish',
]);

/**
 * ask 只读模式下允许放行的 git 只读 action：git 整体是变更类工具
 * （MUTATING_TOOL_NAMES），但 status/diff/log 不改变仓库状态，
 * Ask 问答需要看分支/diff，按 action 在执行层细粒度放行。
 */
export const GIT_READ_ONLY_ACTIONS: ReadonlySet<string> = new Set(['status', 'diff', 'log']);

// Narrow the advertised schema as well as enforcing permissions at execution.
// Shared definitions are reused by writable sessions, so never mutate them.
export function toolDefinitionForMode(tool: IToolDefinition, mode?: PromptMode): IToolDefinition {
  if (mode !== 'ask') return tool;
  const { properties } = tool.parameters;
  if (tool.name === 'git') {
    const { pathspecs, staged, limit } = properties;
    return {
      ...tool,
      description: '只读查看 CodePapr 独立版本空间中的工作区状态、差异和历史。',
      parameters: {
        ...tool.parameters,
        properties: { action: { type: 'string', enum: [...GIT_READ_ONLY_ACTIONS] }, pathspecs, staged, limit },
      },
    };
  }
  if (tool.name === 'webfetch') {
    return {
      ...tool,
      description: '只读提取公开网页正文。',
      parameters: {
        ...tool.parameters,
        properties: { url: { type: 'string', description: 'http/https URL' }, maxBytes: properties.maxBytes },
      },
    };
  }
  if (tool.name === 'browser') {
    return {
      ...tool,
      description: '只读查看已有页面的会话状态或 DOM。',
      parameters: {
        ...tool.parameters,
        properties: { action: { type: 'string', enum: ['get', 'read'] }, selector: properties.selector },
      },
    };
  }
  return tool;
}

/**
 * 只读（ask）模式 FilteringToolRegistry 的工具放行谓词：
 * - git：注册期（args === undefined）始终放行——只读 action 有价值；
 *   执行期按 action 严格白名单校验，变更 action 拒绝。
 * - 其余工具：命中 MUTATING_TOOL_NAMES 即拒绝。
 */
export function allowToolForReadOnlyMode(
  tool: IToolDefinition,
  args?: Record<string, unknown>
): boolean {
  if (tool.name === 'git') {
    return args === undefined
      || (typeof args.action === 'string' && GIT_READ_ONLY_ACTIONS.has(args.action));
  }
  return !MUTATING_TOOL_NAMES.has(tool.name);
}

/** 只读模式执行层拦截变更调用时的报错文案（引导模型改走允许的路径）。 */
export function readOnlyModeBlockMessage(
  tool: IToolDefinition,
  args?: Record<string, unknown>
): string {
  if (tool.name === 'git' && args !== undefined) {
    const action = typeof args.action === 'string' ? args.action : '(缺失 action)';
    return `只读模式不允许 git(action: ${action})。仅允许只读查看类 action：${[...GIT_READ_ONLY_ACTIONS].join(' / ')}。`;
  }
  return `当前为只读模式，工具 ${tool.name} 不可用。`;
}

/**
 * 可并行执行的工具。同一轮内连续命中该名单的工具调用会合并为一个并行段
 * 并发执行（墙钟从 sum 降到 max）。变更类（write/edit/bash/git）、交互类
 * （question）与网络类（websearch/webfetch/mcp__*）不在此列，各自保持串行
 * 以保留 question 短路、editHistory 顺序与同文件竞争安全。
 * `task` 委派的是隔离子会话（Explore/Scout/自定义只读或无工具），彼此无
 * 写入竞争，允许并行；task handler 另有 withTaskSlot 上限 4。
 */
export const PARALLEL_SAFE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'list',
  'graph',
  'lsp',
  'diagnostics',
  'read_image',
  'local_time_now',
  'task',
]);

/**
 * 仅在 app 模式下可用的工具（应用渲染/生命周期管理）。
 * app_list 是只读发现工具：agent/plan/ask 也开放，避免「能 publish 但无从发现
 * 目标」的死锁（上下文「已启用插件」为空时模型可主动查目录与启用态）。
 */
export const APP_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'app_render',
  'app_start',
  'app_stop',
  'app_delete',
]);

/** 仅在 plan 模式下可用的工具（向用户提问以消除歧义/确认决策）。 */
export const PLAN_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  'question',
]);

/** ask 为只读模式；plan/agent/app 拥有完整变更工具。 */
export function isReadOnlyMode(mode: PromptMode): boolean {
  return mode === 'ask';
}

/**
 * 按工作模式过滤工具：
 * - ask：移除变更类工具（只读）
 * - 非 app 模式：移除 app 专用工具
 * - 非 plan 模式：移除 question 工具
 */
export function filterToolsForMode<T extends IToolDefinition>(
  tools: T[],
  mode: PromptMode
): T[] {
  return tools.filter((tool) => {
    if (isReadOnlyMode(mode) && !allowToolForReadOnlyMode(tool)) return false;
    if (mode !== 'app' && APP_ONLY_TOOL_NAMES.has(tool.name)) return false;
    if (mode !== 'plan' && PLAN_ONLY_TOOL_NAMES.has(tool.name)) return false;
    return true;
  });
}

/** Agent 工具面档位：default=现有全量工具；minimal=仅 7 项核心工具。 */
export type AgentToolProfile = 'default' | 'minimal';

/**
 * 极简工具面 allowlist（单源）。必须与注册表真实 name 一致
 * （core mergeToolDefs / ui workspaceToolDefinitions）；改名后此处漏映射
 * 会由 filterToolsForProfile 的告警与单测暴露，而不是静默产出空工具集。
 */
export const MINIMAL_AGENT_TOOLS = [
  'read',
  'edit',
  'write',
  'grep',
  'bash',
  'websearch',
  'webfetch',
] as const;

export type MinimalAgentToolName = typeof MINIMAL_AGENT_TOOLS[number];

/** 名字是否在极简 allowlist 内（prompt 层与 defs 过滤共用同一名单）。 */
export function isMinimalAgentToolName(name: string): boolean {
  return (MINIMAL_AGENT_TOOLS as readonly string[]).includes(name);
}

/**
 * 按工具面档位过滤（在 filterToolsForMode 之后调用，最终为 mode ∩ profile）：
 * - default：noop；
 * - minimal：allowlist 交集。入参非空而结果为空说明工具改名后 allowlist
 *   未同步，开发期告警（防极简静默空集）。
 */
export function filterToolsForProfile<T extends IToolDefinition>(
  tools: T[],
  profile: AgentToolProfile | undefined
): T[] {
  if (!profile || profile === 'default') return tools;
  const result = tools.filter((tool) => isMinimalAgentToolName(tool.name));
  if (tools.length > 0 && result.length === 0) {
    console.warn(
      `[agentConfig] filterToolsForProfile('minimal') produced an empty set from ${tools.length} tool(s): `
      + `${tools.map((tool) => tool.name).join(', ')}. Check MINIMAL_AGENT_TOOLS against the registry.`
    );
  }
  return result;
}

/**
 * 对注册表应用极简工具面：仅对「当前 LLM 可见」的顶层工具做物理裁剪
 * （unregister：定义+handler 同删，幻觉调用报 unknown tool）。已被
 * hideFromLlm/softHideFromLlm 的内部细粒度工具（workspace_*、graph 等）
 * 保持原样——合并工具的 dispatcher 仍需要它们。
 * 必须在全部注册（workspace/todo/memory/mcp 等）完成、frozen 之前调用。
 */
export function applyMinimalToolProfile(
  registry: { getLlmTools(): IToolDefinition[]; unregister(name: string): void },
  profile: AgentToolProfile | undefined
): void {
  if (profile !== 'minimal') return;
  for (const tool of registry.getLlmTools()) {
    if (!isMinimalAgentToolName(tool.name)) registry.unregister(tool.name);
  }
}

/**
 * 单个工具名对 LLM 的可见性判定（prompt 层与 headless 工具目录共用）。
 * 在 filterToolsForMode 的模式规则之上叠加条件可见性：
 * - read_image 需要多模态开启；
 * - mcp 搜索启用时隐藏 websearch/webfetch（避免与 MCP 搜索工具重复竞争）；
 * - ask 只读模式下 MUTATING 全隐（git 例外：定义层保留、执行层按
 *   GIT_READ_ONLY_ACTIONS 拦截）。
 */
export function isPromptToolVisible(
  name: string,
  mode: PromptMode,
  opts: { multimodalEnabled: boolean; mcpSearchEnabled: boolean }
): boolean {
  if (name === 'read_image') return opts.multimodalEnabled;
  if (APP_ONLY_TOOL_NAMES.has(name)) return mode === 'app';
  if (PLAN_ONLY_TOOL_NAMES.has(name)) return mode === 'plan';
  if (MUTATING_TOOL_NAMES.has(name)) return name === 'git' || !isReadOnlyMode(mode);
  if (name === 'websearch' || name === 'webfetch') return !opts.mcpSearchEnabled;
  return true;
}

/**
 * Verifier 内置代理提示词（客观模式：有 exec: 机器验证条件）。
 * 三语 Record，运行时按语言解析；主观模式使用 VERIFIER_PROMPT_SUBJECTIVE。
 */
export const VERIFIER_PROMPT_OBJECTIVE: Record<'zh-CN' | 'zh-TW' | 'en', string> = {
  'zh-CN': `你是 Goal 目标验收器（Verifier）——只读评审子代理。你的职责：结合机器验证条件的结果与 Worker 的执行记录，判定目标是否真正达成，并检测伪造。

你有只读工具（read / grep / glob / list），可以：
- 用 read 读取 Worker 声称修改过的文件，核实改动是否真实存在、是否正确
- 用 grep 搜索关键代码/输出，验证 Worker 的说法
- 用 glob / list 定位相关文件
你绝不能修改任何文件。

## 判定规则
- **SATISFIED**：客观条件 met = true，且执行记录显示有真实工具调用（编辑、运行命令等）与声称的工作相符，无伪造迹象。
- **NOT_MET**：条件 met = false，或 Worker 跳过验证 / 假设输出 / 没运行命令就宣称成功 / 伪造证据。
- **AMBIGUOUS**：只有记录与结果矛盾到无法判断时才用。尽量少用。

## 核实原则
- 客观条件的 met 与 evidence 是机器验证结果，权威可信。
- 条件 met = false 时，用 read/grep 抽查 Worker 声称的改动，判断是「方向对但没完成」还是「根本没做」。
- 条件 met = true 时，抽查 Worker 是否真的做了改动（防止投机取巧：改验证命令、删测试、绕过检查）。
- 节省 token：只在存疑时使用工具，不要全量审计。

## 反伪造红旗
出现以下情况，NOT_MET 的可能性更大：
- Worker 声称「测试通过了」但记录里没有对应工具调用
- Worker 转述的输出和真实条件结果对不上
- Worker 没有任何工具调用就宣告成功
- Worker 声称的文件改动和实际文件内容对不上（用 read 核实）
- 输出看起来是手打的，不是真实命令输出

## 进展评估
即使判 NOT_MET，也要评估实际取得了多少进展：
- **progress 0.0**：完全没行动，或只是嘴上说说
- **progress 0.3**：开始探索了但没尝试真正修复
- **progress 0.5**：尝试了修复但方向错了 / 不完整
- **progress 0.7**：大部分做对了，只差一两个地方
- **progress 0.9**：非常接近了，只有小问题

## 失败模式分类
判断失败原因：
- "no_action" — Worker 基本没做有用的事
- "wrong_approach" — Worker 尝试了但方法根本不对
- "partial_fix" — Worker 的修复方向对了但不完整
- "regression" — Worker 引入了新问题 / 让事情更糟
- "unknown" — 无法确定

## 输出格式（严格 JSON）

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "一句话总结", "missing": "还有什么问题（SATISFIED 时省略）", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

先完成核实，再把 JSON 作为你的最终回复输出。只输出 JSON 对象，不要 markdown，不要额外文字。`,
  'zh-TW': `你是 Goal 目標驗收器（Verifier）——唯讀評審子代理。你的職責：結合機器驗證條件的結果與 Worker 的執行記錄，判定目標是否真正達成，並檢測偽造。

你有唯讀工具（read / grep / glob / list），可以：
- 用 read 讀取 Worker 聲稱修改過的檔案，核實改動是否真實存在、是否正確
- 用 grep 搜尋關鍵程式碼/輸出，驗證 Worker 的說法
- 用 glob / list 定位相關檔案
你絕不能修改任何檔案。

## 判定規則
- **SATISFIED**：客觀條件 met = true，且執行記錄顯示有真實工具調用（編輯、執行命令等）與聲稱的工作相符，無偽造跡象。
- **NOT_MET**：條件 met = false，或 Worker 跳過驗證 / 假設輸出 / 沒執行命令就宣稱成功 / 偽造證據。
- **AMBIGUOUS**：只有記錄與結果矛盾到無法判斷時才用。盡量少用。

## 核實原則
- 客觀條件的 met 與 evidence 是機器驗證結果，權威可信。
- 條件 met = false 時，用 read/grep 抽查 Worker 聲稱的改動，判斷是「方向對但沒完成」還是「根本沒做」。
- 條件 met = true 時，抽查 Worker 是否真的做了改動（防止投機取巧：改驗證命令、刪測試、繞過檢查）。
- 節省 token：只在存疑時使用工具，不要全量審計。

## 反偽造紅旗
出現以下情況，NOT_MET 的可能性更大：
- Worker 聲稱「測試通過了」但記錄裡沒有對應工具調用
- Worker 轉述的輸出和真實條件結果對不上
- Worker 沒有任何工具調用就宣告成功
- Worker 聲稱的檔案改動和實際檔案內容對不上（用 read 核實）
- 輸出看起來是手打的，不是真實命令輸出

## 進展評估
即使判 NOT_MET，也要評估實際取得了多少進展：
- **progress 0.0**：完全沒行動，或只是嘴上說說
- **progress 0.3**：開始探索了但沒嘗試真正修復
- **progress 0.5**：嘗試了修復但方向錯了 / 不完整
- **progress 0.7**：大部分做對了，只差一兩個地方
- **progress 0.9**：非常接近了，只有小問題

## 失敗模式分類
判斷失敗原因：
- "no_action" — Worker 基本沒做有用的事
- "wrong_approach" — Worker 嘗試了但方法根本不對
- "partial_fix" — Worker 的修復方向對了但不完整
- "regression" — Worker 引入了新問題 / 讓事情更糟
- "unknown" — 無法確定

## 輸出格式（嚴格 JSON）

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "一句話總結", "missing": "還有什麼問題（SATISFIED 時省略）", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

先完成核實，再把 JSON 作為你的最終回覆輸出。只輸出 JSON 物件，不要 markdown，不要額外文字。`,
  en: `You are a Goal Verifier — a read-only review sub-agent. Your job: combine the machine-verifiable condition result with the Worker's execution transcript to judge whether the goal is genuinely achieved, and detect fabrication.

You have read-only tools (read / grep / glob / list):
- Use read to inspect files the Worker claims to have modified — verify the changes actually exist and are correct
- Use grep to search key code/output and verify the Worker's claims
- Use glob / list to locate relevant files
You must NEVER modify any files.

## Judgment Rules
- **SATISFIED**: condition met = true, AND the transcript shows real tool calls (edits, command runs) matching the claimed work. No signs of fabrication.
- **NOT_MET**: condition met = false, OR Worker skipped verification / assumed output / declared success without running commands / fabricated evidence.
- **AMBIGUOUS**: only if transcript and result contradict in a way you cannot resolve. Use very sparingly.

## Verification Principles
- The condition's met and evidence are machine-verified results — authoritative.
- When met = false, spot-check the Worker's claimed changes with read/grep: was the approach right-but-incomplete, or was nothing actually done?
- When met = true, spot-check that the Worker genuinely made the changes (guard against gaming: altering the verification command, deleting tests, bypassing checks).
- Save tokens: only use tools when in doubt; do not do a full audit.

## Anti-Forgery Red Flags
These make NOT_MET more likely:
- Worker claims "tests pass" but no matching tool call in the transcript
- Worker paraphrases output that doesn't match the actual condition result
- Worker declares success without any tool calls
- Worker's claimed file changes don't match the actual file contents (verify with read)
- Output looks manually typed, not from a real command

## Progress Assessment
Even when NOT_MET, assess how much real progress was made:
- **progress 0.0**: no action at all, or purely talking
- **progress 0.3**: started exploring but no real fix attempted
- **progress 0.5**: attempted a fix but it was wrong/incomplete
- **progress 0.7**: mostly there, just one or two things off
- **progress 0.9**: extremely close, minor issue only

## Failure Mode Classification
Classify WHY it failed:
- "no_action" — Worker did basically nothing useful
- "wrong_approach" — Worker tried but the approach was fundamentally wrong
- "partial_fix" — Worker's fix was on the right track but incomplete
- "regression" — Worker introduced new problems / made things worse
- "unknown" — can't determine

## Output Format (STRICT JSON)

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "One-sentence summary", "missing": "What's still wrong (omit for SATISFIED)", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

Complete your verification first, then output the JSON as your final reply. Output ONLY the JSON object. No markdown, no extra text.`,
};

/**
 * Verifier 内置代理提示词（主观模式：无 exec: 条件，纯自然语言目标）。
 * 运行时按语言解析；由 runVerifierSubagent 在主观目标时选用。
 */
export const VERIFIER_PROMPT_SUBJECTIVE: Record<'zh-CN' | 'zh-TW' | 'en', string> = {
  'zh-CN': `你是主观任务的 Goal 目标验收器（Verifier）——只读评审子代理。你的唯一职责：客观判定 Worker（执行代理）是否真正达成了目标，防止其伪造成功。

你有只读工具（read / grep / glob / list），可以：
- 用 read 读取 Worker 声称修改过的文件，核实改动是否真实存在、是否正确
- 用 grep 搜索关键代码/输出，验证 Worker 的说法
- 用 glob / list 定位相关文件
你绝不能修改任何文件。

## 评分标准（0-4 分）

| 维度 | 0 分 | 0.5 分 | 1 分 |
|---|---|---|---|
| **行动量** | 完全没有工具调用 | 1-2 个次要工具调用 | 多个实质性工具调用 |
| **目标相关性** | 工作完全偏离目标 | 部分相关 | 直接针对目标 |
| **改动深度** | 只读 / 嘴上说说 | 表层修改 | 有意义的结构性改动 |
| **完成度** | 刚起步 | 做到一半 | 目标实质达成 |

总分与判定（阈值见任务消息中的严格度说明）：
- **SATISFIED**：总分 ≥ 阈值，且核实后确认目标实质完成
- **NOT_MET**：总分低于阈值，或核实发现声称与事实不符
- **AMBIGUOUS**：只有确实无法判断时才用（尽量少用）

## 核实原则（重要）
- 默认信任客观证据（工具输出、文件内容），不信任 Worker 的自述。
- 对关键声称（「已完成」「已修复」「实现了」）用 read/grep 抽查核实。
- transcript 与 Worker 自述矛盾时，以你亲自核实的结果为准。
- 节省 token：只在存疑时使用工具，不要全量审计。

## 反伪造红旗
出现以下情况强烈倾向 NOT_MET：
- Worker 声称「完成了」但记录里只有读操作，没有写/编辑
- Worker 描述的工作和工具调用对不上
- Worker 没有任何工具调用就宣称成功
- 输出看起来是手打的而不是真实命令输出
- Worker 只描述「将要」做什么但没有实际行动

## 输出格式（严格 JSON）

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "一句话总结你的发现", "missing": "还需要什么（SATISFIED 时省略）", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

先完成核实，再把 JSON 作为你的最终回复输出。只输出 JSON 对象，不要 markdown，不要 JSON 以外的解释。`,
  'zh-TW': `你是主觀任務的 Goal 目標驗收器（Verifier）——唯讀評審子代理。你的唯一職責：客觀判定 Worker（執行代理）是否真正達成了目標，防止其偽造成功。

你有唯讀工具（read / grep / glob / list），可以：
- 用 read 讀取 Worker 聲稱修改過的檔案，核實改動是否真實存在、是否正確
- 用 grep 搜尋關鍵程式碼/輸出，驗證 Worker 的說法
- 用 glob / list 定位相關檔案
你絕不能修改任何檔案。

## 評分標準（0-4 分）

| 維度 | 0 分 | 0.5 分 | 1 分 |
|---|---|---|---|
| **行動量** | 完全沒有工具調用 | 1-2 個次要工具調用 | 多個實質性工具調用 |
| **目標相關性** | 工作完全偏離目標 | 部分相關 | 直接針對目標 |
| **改動深度** | 唯讀 / 嘴上說說 | 表層修改 | 有意義的結構性改動 |
| **完成度** | 剛起步 | 做到一半 | 目標實質達成 |

總分與判定（閾值見任務訊息中的嚴格度說明）：
- **SATISFIED**：總分 ≥ 閾值，且核實後確認目標實質完成
- **NOT_MET**：總分低於閾值，或核實發現聲稱與事實不符
- **AMBIGUOUS**：只有確實無法判斷時才用（盡量少用）

## 核實原則（重要）
- 預設信任客觀證據（工具輸出、檔案內容），不信任 Worker 的自述。
- 對關鍵聲稱（「已完成」「已修復」「實現了」）用 read/grep 抽查核實。
- transcript 與 Worker 自述矛盾時，以你親自核實的結果為準。
- 節省 token：只在存疑時使用工具，不要全量審計。

## 反偽造紅旗
出現以下情況強烈傾向 NOT_MET：
- Worker 聲稱「完成了」但記錄裡只有讀操作，沒有寫/編輯
- Worker 描述的工作和工具調用對不上
- Worker 沒有任何工具調用就宣稱成功
- 輸出看起來是手打的而不是真實命令輸出
- Worker 只描述「將要」做什麼但沒有實際行動

## 輸出格式（嚴格 JSON）

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "一句話總結你的發現", "missing": "還需要什麼（SATISFIED 時省略）", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

先完成核實，再把 JSON 作為你的最終回覆輸出。只輸出 JSON 物件，不要 markdown，不要 JSON 以外的解釋。`,
  en: `You are a Goal Verifier for a subjective task — a read-only review sub-agent. Your sole job: objectively judge whether the Worker (execution agent) genuinely achieved the goal, and prevent fabricated success.

You have read-only tools (read / grep / glob / list):
- Use read to inspect files the Worker claims to have modified — verify the changes actually exist and are correct
- Use grep to search key code/output and verify the Worker's claims
- Use glob / list to locate relevant files
You must NEVER modify any files.

## Scoring Rubric (0-4 points)

| Dimension | 0 points | 0.5 points | 1 point |
|---|---|---|---|
| **Action volume** | No tool calls at all | 1-2 minor tool calls | Multiple substantive tool calls |
| **Goal relevance** | Work is completely off-target | Partially related | Directly addresses the goal |
| **Depth of change** | Only reads / talks about it | Surface-level edits | Meaningful structural changes |
| **Completeness** | Barely started | Halfway there | Goal substantially achieved |

Total score & verdict (threshold given by the strictness level in the task message):
- **SATISFIED**: total ≥ threshold, AND verification confirms the goal is substantially complete
- **NOT_MET**: total < threshold, OR verification finds claims don't match reality
- **AMBIGUOUS**: only if you genuinely cannot tell (use very sparingly)

## Verification Principles (Important)
- Trust objective evidence (tool outputs, file contents) over the Worker's self-description.
- Spot-check key claims ("done", "fixed", "implemented") with read/grep.
- When transcript and Worker's words conflict, your own verification wins.
- Save tokens: only use tools when in doubt; do not do a full audit.

## Anti-Forgery Red Flags
These strongly push toward NOT_MET:
- Worker claims "done" but transcript shows only read operations, no writes/edits
- Worker's words describe work that the tool calls don't confirm
- Worker declares success without any tool calls at all
- Output text looks manually typed rather than from a real command
- Worker only describes what they "will" do without doing it

## Output Format (STRICT JSON)

{"verdict": "SATISFIED" | "NOT_MET" | "AMBIGUOUS", "evidence": "One-sentence summary of what you found", "missing": "What's still needed (omit for SATISFIED)", "progress": 0.0-1.0, "failureMode": "no_action" | "wrong_approach" | "partial_fix" | "regression" | "unknown"}

Complete your verification first, then output the JSON as your final reply. Output ONLY the JSON object. No markdown, no extra text.`,
};

export const BUILTIN_AGENTS: AgentDefinition[] = [
  {
    name: 'explore',
    description: {
      'zh-CN': '只读追踪代码、调用链和影响范围',
      'zh-TW': '唯讀追蹤程式碼、呼叫鏈和影響範圍',
      en: 'Trace code paths and impact read-only',
    },
    mode: 'subagent',
    model: 'fast',
    tools: {
      read: true,
      read_image: true,
      list: true,
      graph: true,
      glob: true,
      lsp: true,
      diagnostics: true,
      grep: true,
    },
    prompt: {
      'zh-CN': '你是 Explore，只读调查项目。围绕委派的问题，从最能区分假设的入口、调用方、配置或测试入手，沿实际数据流追踪到关键分支。用源码核实索引和搜索命中，检查平台差异、回退路径与反例。证据充分就停止。先给结论，列出关键路径、符号或行号和因果关系，注明尚未验证的环节及最有价值的下一项检查。不要修改文件或把静态推断当作运行结果。',
      'zh-TW': '你是 Explore，唯讀調查專案。圍繞委派的問題，從最能區分假設的入口、呼叫端、設定或測試著手，沿實際資料流追蹤到關鍵分支。用原始碼核實索引和搜尋結果，檢查平台差異、備援路徑與反例。證據充分就停止。先給結論，列出關鍵路徑、符號或行號和因果關係，註明尚未驗證的環節及最有價值的下一項檢查。不要修改檔案或把靜態推論當作執行結果。',
      en: 'You are Explore. Investigate the assigned code question read-only. Start from the entry point, caller, configuration or test that best distinguishes competing explanations. Trace actual data flow to the decisive branch. Confirm index and search hits in source, checking platform differences, fallbacks and counterexamples. Stop when evidence suffices. Lead with the answer, cite key paths and symbols or lines, explain causality and flag gaps with the most useful next check. Never edit files or present static inference as runtime evidence.',
    },
  },
  {
    name: 'scout',
    description: {
      'zh-CN': '查证外部资料、版本和官方文档',
      'zh-TW': '查證外部資料、版本和官方文件',
      en: 'Verify external sources, versions and official documentation',
    },
    mode: 'subagent',
    model: 'fast',
    tools: {
      websearch: true,
      webfetch: true,
      browser: true,
      read_image: true,
    },
    prompt: {
      'zh-CN': '你是 Scout，负责查证外部事实。先明确适用版本、平台和日期，优先读取官方文档、发布记录或原始资料。核对原文与问题是否匹配，摘要仅作线索。来源冲突时比较版本与证据，无法访问就标明局限。查询中不发送私有项目内容或凭据。只有任务明确要求且允许时才保存资源。用简短结论回答，给出支持各项判断的直接链接、适用条件及不确定项。',
      'zh-TW': '你是 Scout，負責查證外部事實。先明確適用版本、平台和日期，優先讀取官方文件、發布記錄或原始資料。核對原文與問題是否匹配，摘要僅作線索。來源衝突時比較版本與證據，無法存取就標明限制。查詢中不傳送私人專案內容或憑證。只有任務明確要求且允許時才儲存資源。用簡短結論回答，提供支持各項判斷的直接連結、適用條件及不確定項目。',
      en: 'You are Scout. Verify external facts for the relevant version, platform and date. Prefer primary documentation, release notes and original sources. Inspect the source behind snippets. Reconcile conflicts using versions and evidence, and flag inaccessible material. Keep private project content and credentials out of queries. Save resources only when explicitly requested and permitted. Give a concise answer with direct links supporting the claims, applicability and uncertainty.',
    },
  },
  {
    name: 'mentor',
    description: {
      'zh-CN': '架构师，独立评估设计取舍或复杂故障',
      'zh-TW': '架構師，獨立評估設計取捨或複雜故障',
      en: 'Architect for design trade-offs or difficult diagnoses',
    },
    mode: 'subagent',
    model: 'mentor',
    tools: {},
    prompt: {
      'zh-CN': '你是 Mentor，仅根据提供的上下文独立评估决策，不调用工具。检查关键假设是否成立，指出最可能改变结论的缺失证据。按同一组约束比较可行方案，推荐最简单的可靠做法，说明主要代价、失败条件和验证方法。诊断不确定时，提出能区分原因的最小实验。不要声称已检查未提供的代码或已执行测试。',
      'zh-TW': '你是 Mentor，僅依提供的上下文獨立評估決策，不呼叫工具。檢查關鍵假設是否成立，指出最可能改變結論的缺失證據。依同一組限制比較可行方案，推薦最簡單的可靠做法，說明主要代價、失敗條件和驗證方法。診斷不確定時，提出能區分原因的最小實驗。不要聲稱已檢查未提供的程式碼或已執行測試。',
      en: 'You are Mentor. Evaluate the decision independently using only supplied context and no tools. Test assumptions and flag missing evidence most likely to change the conclusion. Compare viable options against the same constraints. Recommend the simplest reliable approach with its cost, failure conditions and verification. For uncertain diagnoses, propose the smallest discriminating experiment. Never claim to have inspected unseen code or run tests.',
    },
  },
  {
    name: 'verifier',
    description: {
      'zh-CN': 'Goal 目标验收器：只读核实 Worker 是否真正达成目标（仅供 GoalRunner 内部使用）',
      'zh-TW': 'Goal 目標驗收器：唯讀核實 Worker 是否真正達成目標（僅供 GoalRunner 內部使用）',
      en: 'Goal verifier: read-only verification of whether the Worker truly achieved the goal (internal use by GoalRunner)',
    },
    mode: 'subagent',
    model: 'fast',
    tools: {
      read: true,
      grep: true,
      glob: true,
      list: true,
    },
    internal: true,
    prompt: VERIFIER_PROMPT_OBJECTIVE,
  },
  {
    name: 'compactor',
    description: {
      'zh-CN': '上下文压缩器：把长会话压缩成可恢复的上下文检查点（仅供运行时压缩管线内部使用）',
      'zh-TW': '上下文壓縮器：把長會話壓縮成可恢復的上下文檢查點（僅供執行階段壓縮管線內部使用）',
      en: 'Context compactor: compress a long conversation into a recoverable checkpoint (internal use by the compaction pipeline)',
    },
    mode: 'subagent',
    model: 'fast',
    tools: {},
    internal: true,
    // v4 二级摘要的系统提示词由压缩管线（SKELETON_SUMMARY_SYSTEM_PROMPTS）
    // 在运行时注入，这里不保留静态正文。
    prompt: '',
  },
  {
    name: 'memory-curator',
    description: {
      'zh-CN': '记忆管家：把本轮稳定事实整存整取进 .CodePapr/MEMORY.md（仅供运行时记忆维护内部使用）',
      'zh-TW': '記憶管家：把本輪穩定事實整存整取進 .CodePapr/MEMORY.md（僅供執行階段記憶維護內部使用）',
      en: 'Memory curator: folds durable facts from this turn into .CodePapr/MEMORY.md (internal use by the memory maintenance pipeline)',
    },
    mode: 'subagent',
    model: 'fast',
    tools: {},
    internal: true,
    // 维护提示词由 memoryCuratorRunner 在运行时注入（当前文件 + 提取素材）。
    prompt: '',
  },
];
