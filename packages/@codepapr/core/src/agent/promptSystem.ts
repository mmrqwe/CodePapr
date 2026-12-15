import {
  BUILTIN_AGENTS, MINIMAL_AGENT_TOOLS, isMinimalAgentToolName, isPromptToolVisible,
  listDelegableAgents, resolveAgentDescription,
} from './agentConfig';
import { ROLE, SPECIALIST, modeGuidance, toolGuidance } from './promptGuidance';
import { APP_GUIDANCE } from './appGuidance';

export type PromptMode = 'ask' | 'plan' | 'agent' | 'app';
export type PromptLang = 'zh-CN' | 'zh-TW' | 'en';

export interface PromptValidationResult {
  valid: boolean;
  issues: string[];
}

export interface DelegableAgentHint {
  name: string;
  description: string;
}

export interface BuildModeSystemPromptOptions {
  mode: PromptMode;
  workspacePath: string;
  lang?: PromptLang;
  toolNames?: readonly string[];
  mentorEnabled?: boolean;
  memoryEnabled?: boolean;
  /** task 工具可见的子代理（已过滤 internal / primary / 未启用 mentor）。 */
  delegableAgents?: readonly DelegableAgentHint[];
  /** 工具面档位；按模式和实际工具集合选择指导。 */
  toolProfile?: 'default' | 'minimal';
}

export interface BuildRuntimeSystemPromptOptions extends BuildModeSystemPromptOptions {
  extraSections?: readonly string[];
  rulesSection?: string;
  subagent?: boolean;
}

export interface BuildRuntimeUserPromptOptions {
  mode: PromptMode;
  input: string;
  workspacePath: string;
  lang?: PromptLang;
  runtimeContextSection?: string;
  todoDigest?: string;
}

export interface BuildSessionBootstrapPromptOptions {
  workspacePath: string;
  lang?: PromptLang;
  skillsSection?: string;
  /** 已启用且声明了 inbox 的插件/应用摘要（Agent 推送契约）。无目标时省略。 */
  pluginsSection?: string;
  memorySection?: string;
  customPromptSection?: string;
  projectGraphSummary?: string;
  /** 工具面说明（极简工具面时替代 skills/plugins/memory 枚举的一段话）。 */
  toolSurfaceSection?: string;
}

export type UserPromptSectionKey =
  | 'execution'
  | 'change'
  | 'validation'
  | 'risk'
  | 'response'
  | 'appendix';

export type UserPromptSections = Record<UserPromptSectionKey, string>;

const UI_TOOL_DEFAULTS = [
  'read',
  'read_image',
  'write',
  'edit',
  'patch',
  'grep',
  'glob',
  'list',
  'lsp',
  'lsp_edit',
  'diagnostics',
  'git',
  'bash',
  'browser',
  'websearch',
  'webfetch',
  'app_render',
  'app_list',
  'app_start',
  'app_stop',
  'app_delete',
  'app_publish',
  'skill',
  'question',
  'task',
  'todo',
] as const;

const SECTION_LABELS: Record<
  PromptLang,
  {
    workspace: string;
    workspaceFallback: string;
    task: string;
    question: string;
    app: string;
    skills: string;
    memory: string;
    customGuidance: string;
    todoDigest: string;
  }
> = {
  'zh-CN': {
    workspace: '## 项目文件夹',
    workspaceFallback: '未选择项目文件夹。若任务需要访问文件，请先提醒用户选择项目文件夹；Ask 模式可基于已提供内容回答。',
    task: '## 目标',
    question: '## 问题',
    app: '## 应用任务',
    skills: '## 项目 Skills',
    memory: '## 项目记忆',
    customGuidance: '## 长期附加指导',
    todoDigest: '## 当前任务清单（背景进度，仅供了解；当前回合的行动以用户最新消息为准）',
  },
  'zh-TW': {
    workspace: '## 項目文件夾',
    workspaceFallback: '未選擇項目文件夾。若任務需要訪問文件，請先提醒用戶選擇項目文件夾；Ask 模式可基於已提供內容回答。',
    task: '## 目標',
    question: '## 問題',
    app: '## 應用任務',
    skills: '## 項目 Skills',
    memory: '## 項目記憶',
    customGuidance: '## 長期附加指導',
    todoDigest: '## 當前任務清單（背景進度，僅供了解；當前回合的行動以用戶最新訊息為準）',
  },
  en: {
    workspace: '## Workspace',
    workspaceFallback: 'No project folder selected. If the task needs file access, ask the user to select one first; Ask mode may still answer from the provided content.',
    task: '## Objective',
    question: '## Question',
    app: '## App Task',
    skills: '## Relevant Skills',
    memory: '## Project Memory',
    customGuidance: '## Persistent Custom Guidance',
    todoDigest: '## Current Task List (background progress, for awareness only; the current turn follows the user\'s latest message)',
  },
};

export const USER_PROMPT_SECTION_ORDER: UserPromptSectionKey[] = [
  'execution',
  'change',
  'validation',
  'risk',
  'response',
  'appendix',
];

const USER_PROMPT_SECTION_TITLES: Record<PromptLang, Record<UserPromptSectionKey, string>> = {
  'zh-CN': {
    execution: '执行方式',
    change: '修改策略',
    validation: '验证要求',
    risk: '风险与兼容性',
    response: '输出风格',
    appendix: '补充约束',
  },
  'zh-TW': {
    execution: '執行方式',
    change: '修改策略',
    validation: '驗證要求',
    risk: '風險與兼容性',
    response: '輸出風格',
    appendix: '補充約束',
  },
  en: {
    execution: 'Execution Style',
    change: 'Change Strategy',
    validation: 'Validation Requirements',
    risk: 'Risk And Compatibility',
    response: 'Response Style',
    appendix: 'Additional Constraints',
  },
};

const USER_PROMPT_SECTION_DEFAULTS: Record<PromptLang, UserPromptSections> = {
  'zh-CN': {
    execution:
      '面对明确的编码、修复、实现和修改任务时，优先直接执行，不要停留在泛泛讨论或重复复述需求。',
    change:
      '优先采用最小且安全的改动；除非有明确收益，否则不要顺手扩大重构范围。修改时尽量保持现有结构、命名和对外行为稳定。',
    validation:
      '根据影响范围验证实际行为，重大修改运行相关测试和编译。若无法完成验证，必须明确说明哪些没有跑、阻塞原因是什么。',
    risk:
      '优先保持向后兼容和低回归风险。若修改会影响运行行为、构建链路或发布结果，需要在最终说明里简短指出风险点。',
    response:
      '回答保持直接、简洁、可执行。总结时优先说明完成结果、关键改动、验证方式和剩余风险，避免空泛表述。当引用项目文件时，请使用 codepapr-file: 格式：[路径/文件名](codepapr-file:路径/文件名)。',
    appendix: '',
  },
  'zh-TW': {
    execution:
      '面對明確的編碼、修復、實現和修改任務時，優先直接執行，不要停留在泛泛討論或重複復述需求。',
    change:
      '優先採用最小且安全的改動；除非有明確收益，否則不要順手擴大重構範圍。修改時盡量保持現有結構、命名和對外行為穩定。',
    validation:
      '依影響範圍驗證實際行為，重大變更執行相關測試和編譯。若無法完成驗證，必須明確說明哪些沒有跑、阻塞原因是什麼。',
    risk:
      '優先保持向後兼容和低回歸風險。若修改會影響運行行為、構建鏈路或發布結果，需要在最終說明裡簡短指出風險點。',
    response:
      '回答保持直接、簡潔、可執行。總結時優先說明完成結果、關鍵改動、驗證方式和剩餘風險，避免空泛表述。引用專案檔案時，請使用 codepapr-file: 格式：[路徑/檔名](codepapr-file:路徑/檔名)。',
    appendix: '',
  },
  en: {
    execution:
      'For clear coding, fix, implementation, and modification tasks, prefer direct execution instead of repeating the request or staying in abstract discussion.',
    change:
      'Prefer the smallest safe change. Do not widen the refactor scope unless there is a clear payoff. Keep existing structure, naming, and external behavior stable when possible.',
    validation:
      'Verify affected behavior. Run relevant tests and builds for significant changes. If verification cannot be completed, state exactly what was not run and why.',
    risk:
      'Prefer backward compatibility and low regression risk. If a change can affect runtime behavior, the build chain, or publish output, call that out briefly in the final summary.',
    response:
      'Keep answers direct, concise, and actionable. In summaries, prioritize completed results, key changes, validation, and remaining risk over generic narration. When referencing project files, use the codepapr-file: scheme: [path/to/file.ts](codepapr-file:path/to/file.ts).',
    appendix: '',
  },
};

function normalizeLang(lang?: PromptLang): PromptLang {
  return lang === 'zh-TW' || lang === 'en' ? lang : 'zh-CN';
}

export const DEFAULT_CODING_SYSTEM_PROMPT = ROLE['zh-CN'];
export const DEFAULT_PROMPT_TOOL_NAMES = [...UI_TOOL_DEFAULTS];

/** prompt 文案中可能被引用的工具 id 全集（含主代理软隐藏的 graph）。 */
const PROMPT_KNOWN_TOOL_IDS: ReadonlySet<string> = new Set<string>([
  ...UI_TOOL_DEFAULTS,
  'graph',
]);

/**
 * 提取一行提示词里「工具用法」形态的工具引用：`todo`、`diagnostics(...)`、
 * read/graph/lsp 斜杠链、[tool] 标记、list（目录树）这类紧跟括号/括号的裸名。
 * 刻意不匹配普通英文单词（避免把 prose 里的 "list" 误判为工具），只认这些
 * 明确在教模型调工具的形态。
 */
export function collectPromptToolRefs(line: string): Set<string> {
  const refs = new Set<string>();
  const consider = (token: string): void => {
    const head = token.trim().split(/[(\s:：，,、]/)[0];
    if (PROMPT_KNOWN_TOOL_IDS.has(head)) refs.add(head);
  };
  for (const match of line.matchAll(/`([^`\n]+)`/g)) consider(match[1]);
  for (const match of line.matchAll(/\b([a-z_]+(?:\/[a-z_]+)+)\b/g)) {
    const parts = match[1].split('/');
    // 全段都是工具 id 才算工具引用（`bash(action: list/stop)` 里的 list/stop
    // 是 action 枚举值，不是 list 工具）。
    if (parts.every((part) => PROMPT_KNOWN_TOOL_IDS.has(part))) {
      for (const part of parts) refs.add(part);
    }
  }
  for (const match of line.matchAll(/\[([a-z_]+)\]/g)) consider(match[1]);
  for (const match of line.matchAll(/\b([a-z_]+)\s*[（(]/g)) consider(match[1]);
  // app_* / memory_* 前缀族是强标识（普通英文/中文不会撞这些 token），裸词也算引用。
  for (const match of line.matchAll(/\b(app_[a-z_]+|memory_[a-z_]+)\b/g)) consider(match[1]);
  return refs;
}

export function createDefaultUserPromptSections(lang?: PromptLang): UserPromptSections {
  const promptLang = normalizeLang(lang);
  return { ...USER_PROMPT_SECTION_DEFAULTS[promptLang] };
}

export function buildStructuredUserPrompt(sections: UserPromptSections, lang?: PromptLang): string {
  const promptLang = normalizeLang(lang);
  const titles = USER_PROMPT_SECTION_TITLES[promptLang];

  return USER_PROMPT_SECTION_ORDER.map((key) => {
    const content = sections[key]?.trim() ?? '';
    if (!content) {
      return '';
    }
    return `## ${titles[key]}\n${content}`;
  })
    .filter(Boolean)
    .join('\n\n');
}

export function parseStructuredUserPrompt(prompt: string): UserPromptSections | null {
  const trimmed = prompt.trim();
  if (!trimmed) {
    return null;
  }

  for (const lang of ['zh-CN', 'zh-TW', 'en'] as const) {
    const titles = USER_PROMPT_SECTION_TITLES[lang];
    const headingToKey = new Map<string, UserPromptSectionKey>(
      USER_PROMPT_SECTION_ORDER.map((key) => [`## ${titles[key]}`, key])
    );
    const sections = USER_PROMPT_SECTION_ORDER.reduce(
      (acc, key) => ({ ...acc, [key]: '' }),
      {} as UserPromptSections
    );
    const lines = trimmed.split(/\r?\n/);
    let currentKey: UserPromptSectionKey | null = null;
    let matchedHeading = false;

    for (const line of lines) {
      const key = headingToKey.get(line.trim());
      if (key) {
        currentKey = key;
        matchedHeading = true;
        continue;
      }
      if (!currentKey) {
        continue;
      }
      sections[currentKey] = sections[currentKey]
        ? `${sections[currentKey]}\n${line}`
        : line;
    }

    if (!matchedHeading) {
      continue;
    }

    for (const key of USER_PROMPT_SECTION_ORDER) {
      sections[key] = sections[key].trim();
    }
    return sections;
  }

  return null;
}

export function validateUserPrompt(prompt: string): PromptValidationResult {
  const issues: string[] = [];
  const patterns = [
    { re: /\$\{[^}]+\}/g, name: '${var} 模板' },
    { re: /\{\{[^}]+\}\}/g, name: '{{var}} 模板' },
    { re: /\[TIMESTAMP\]/gi, name: '[TIMESTAMP]' },
    { re: /\[DATE\]/gi, name: '[DATE]' },
    { re: /\[NOW\]/gi, name: '[NOW]' },
  ];
  for (const { re, name } of patterns) {
    if (re.test(prompt)) {
      issues.push(`检测到动态内容: ${name}`);
    }
  }
  return { valid: issues.length === 0, issues };
}

const MEMORY_HINT: Record<PromptLang, string> = {
  'zh-CN': '[项目记忆] .CodePapr/MEMORY.md 由记忆管家维护，不直接写入。新增长期有效、已核实且不敏感的事实时，可在答复末尾另起一行写「记忆候选：」及内容。',
  'zh-TW': '[專案記憶] .CodePapr/MEMORY.md 由記憶管家維護，不直接寫入。新增長期有效、已核實且不敏感的事實時，可在答覆末尾另起一行寫「記憶候選：」及內容。',
  en: '[Project Memory] The curator maintains .CodePapr/MEMORY.md. Do not edit it directly. For new durable, verified, non-sensitive facts, you may add a final line starting with “Memory candidate:”.',
};

function visibleInMode(name: string, mode: PromptMode): boolean {
  return isPromptToolVisible(name, mode, { multimodalEnabled: true, mcpSearchEnabled: false });
}

export function buildModeSystemPrompt(options: BuildModeSystemPromptOptions): string {
  const lang = normalizeLang(options.lang);
  const { mode } = options;
  const minimal = options.toolProfile === 'minimal';
  const tools = new Set((options.toolNames ?? DEFAULT_PROMPT_TOOL_NAMES)
    .filter(name => visibleInMode(name, mode) && (!minimal || isMinimalAgentToolName(name))));
  const agents = options.delegableAgents ?? listDelegableAgents(BUILTIN_AGENTS)
    .filter(agent => agent.model !== 'mentor' || options.mentorEnabled)
    .map(agent => ({ name: agent.name, description: resolveAgentDescription(agent, lang) }));

  return [
    modeGuidance(lang, mode),
    !options.workspacePath?.trim() && SECTION_LABELS[lang].workspaceFallback,
    mode === 'app' && APP_GUIDANCE[lang],
    ...toolGuidance(lang, mode, tools, agents),
    mode === 'agent' && !minimal && options.memoryEnabled !== false && MEMORY_HINT[lang],
  ].filter(Boolean).join('\n');
}

export function buildRuntimeSystemPrompt(options: BuildRuntimeSystemPromptOptions): string {
  const lang = normalizeLang(options.lang);
  return [
    options.subagent ? SPECIALIST[lang] : ROLE[lang],
    ...(options.extraSections ?? []).map(section => section.trim()),
    options.rulesSection?.trim(),
    !options.subagent && buildModeSystemPrompt(options),
  ].filter(Boolean).join('\n\n');
}

export function buildMinimalToolSurfaceSection(lang?: PromptLang, mode: PromptMode = 'agent'): string {
  const tools = MINIMAL_AGENT_TOOLS.filter(name => visibleInMode(name, mode)).join(' / ');
  const header = lang === 'en' ? 'Tool Surface (Minimal)' : lang === 'zh-TW' ? '工具面（極簡）' : '工具面（极简）';
  return `## ${header}\n${tools}`;
}

export function buildSessionBootstrapPrompt(options: BuildSessionBootstrapPromptOptions): string {
  const lang = normalizeLang(options.lang);
  const labels = SECTION_LABELS[lang];
  const skillsSection = options.skillsSection?.trim();
  const pluginsSection = options.pluginsSection?.trim();
  const memorySection = options.memorySection?.trim();
  const customPromptSection = options.customPromptSection?.trim();
  const projectGraphSummary = options.projectGraphSummary?.trim();
  const workspacePath = options.workspacePath?.trim();
  const toolSurfaceSection = options.toolSurfaceSection?.trim();

  return [
    `# CodePapr ${lang === 'en' ? 'Session Context' : '会话上下文'}`,
    // 工作区绝对路径属于会话/工作区状态，不进 ImmutablePrefix（ADR-001 分层），
    // 渲染在按会话冻结、按压缩 epoch 刷新的 Bootstrap 层。
    ...(workspacePath ? ['', labels.workspace, workspacePath] : []),
    ...(toolSurfaceSection ? ['', toolSurfaceSection] : []),
    ...(skillsSection ? ['', skillsSection] : []),
    ...(pluginsSection ? ['', pluginsSection] : []),
    ...(memorySection
      ? [
          '',
          labels.memory,
          lang === 'en'
            ? 'This is knowledge accumulated from previous sessions. Treat it as project-specific context that may help avoid repeating past mistakes.'
            : lang === 'zh-TW'
            ? '以下是從過去工作階段累積的項目知識。將它作為項目特定背景，有助於避免重複過去的錯誤。'
            : '以下是从过去工作阶段积累的项目知识。将它作为项目特定背景，有助于避免重复过去的错误。',
          '',
          memorySection,
        ]
      : []),
    ...(projectGraphSummary ? ['', '## 项目结构概览', projectGraphSummary] : []),
    ...(customPromptSection
      ? [
          '',
          labels.customGuidance,
          lang === 'en'
            ? 'The following additional guidance is stable session guidance. Apply it as additive guidance only.'
            : lang === 'zh-TW'
            ? '以下為附加穩定指導，只作為補充約束生效。'
            : '以下为附加稳定指导，只作为补充约束生效。',
          '',
          customPromptSection,
        ]
      : []),
  ]
    .filter(Boolean)
    .join('\n');
}

function shouldIncludePreciseRuntimeTime(input: string): boolean {
  return /(几点|幾點|现在|現在|当前时间|當前時間|多久|倒计时|倒計時|开盘|開盤|收盘|收盤|cron|schedule|deadline|now|current time|what time|how long|countdown|market open|market close)/i.test(input);
}

function buildDefaultRuntimeContext(input: string, lang: PromptLang): string {
  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
  const year = String(now.getFullYear());
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const date = `${year}-${month}-${day}`;
  const includeTime = shouldIncludePreciseRuntimeTime(input);

  if (lang === 'en') {
    return [
      `- Current local date: ${date}`,
      ...(includeTime ? [`- Current local time: ${now.toLocaleTimeString()}`] : []),
      `- Time zone: ${timeZone}`,
    ].join('\n');
  }
  if (lang === 'zh-TW') {
    return [
      `- 當前本地日期：${date}`,
      ...(includeTime ? [`- 當前本地時間：${now.toLocaleTimeString()}`] : []),
      `- 時區：${timeZone}`,
    ].join('\n');
  }
  return [
    `- 当前本地日期：${date}`,
    ...(includeTime ? [`- 当前本地时间：${now.toLocaleTimeString()}`] : []),
    `- 时区：${timeZone}`,
  ].join('\n');
}

export function buildRuntimeUserPrompt(options: BuildRuntimeUserPromptOptions): string {
  const lang = normalizeLang(options.lang);
  const labels = SECTION_LABELS[lang];
  const runtimeContext = options.runtimeContextSection?.trim() || buildDefaultRuntimeContext(options.input, lang);
  const runtimeContextTitle = lang === 'en' ? '## Runtime Context' : lang === 'zh-TW' ? '## 運行時上下文' : '## 运行时上下文';

  return [
    `# CodePapr ${options.mode.toUpperCase()} ${lang === 'en' ? 'Mode' : '模式'}`,
    '',
    options.mode === 'ask' ? labels.question : options.mode === 'app' ? labels.app : labels.task,
    options.input.trim(),
    ...(runtimeContext ? ['', runtimeContextTitle, runtimeContext] : []),
    ...(options.todoDigest?.trim() ? ['', labels.todoDigest, options.todoDigest.trim()] : []),
  ].join('\n');
}
