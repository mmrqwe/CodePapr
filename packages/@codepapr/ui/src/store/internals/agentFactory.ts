import {
  Agent,
  AppendOnlyLog,
  ImmutablePrefix,
  Session,
  ToolRegistry,
  FilteringToolRegistry,
  allowToolForReadOnlyMode,
  readOnlyModeBlockMessage,
  isReadOnlyMode,
  applyMinimalToolProfile,
  generateToolOutputFilename,
  type AgentDefinition,
  type EditHistory,
  type SkillDefinition,
  type ToolOutputTruncationOptions,
  SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
  PERMISSION_WAITING_TOOL_TIMEOUTS,
} from '@codepapr/core';
import type { PromptMode } from '@codepapr/core';
import { CacheValidator, RequestBuilder } from '@codepapr/api';
import type { ICacheStatistics, IAgentResponse, IImageContent, IMessage, IToolDefinition } from '@codepapr/types';
import {
  WorkerBackedAgent,
  type AgentRuntimeHandle,
  type AgentRuntimeStreamEvent,
} from '../../agent/WorkerBackedAgent';
import type { MidLoopCompactionCommit, WorkerAgentRuntimeConfig } from '../../agent/agentWorkerProtocol';
import { createContextCompactionHandler } from '../../agent/compactionHandler';
import { buildSubagentContext, buildToolContextConfig } from '../../agent/subagentContext';
import { SidecarTransport } from '../../agent/sidecarTransport';
import { IS_LITE } from '../../buildFlavor';
import { registerWorkspaceTools } from '../../tools/workspaceTools';
import { bindWorkspaceFileTurn } from '../../tools/workspaceFileVersions';
import { registerMediaTool, resolveMediaProvider } from '../../tools/mediaTools';
import { registerUiTaskTool, type UiTaskToolContext } from '../../tools/uiTaskTool';
import { addTierUsage, withSubagentUsage } from '../../utils/agentUsage';

import { registerMcpTools } from '../../tools/mcpTools';
import { registerTodoListTools } from '../../tools/todoListTool';
import { mcpSearchHidesNativeWeb } from '../../utils/mcpTypes';
import {
  buildProviderInstance,
  shouldUseSidecarAgentRuntime,
  shouldUseWorkerAgentRuntime,
  toWorkerAgentSettings,
} from './providerFactory';
import { resolveProviderName } from './settingsNormalizer';
import { chatCompactionSettings, chatProfileOverride, resolveChatProviderRoute, resolveMentorProviderRoute } from './workerSettings';
import { modelSupportsVision, shouldExposeReadImage } from '../../utils/visionRouting';
import { replaceImagesInToolResult } from '../../utils/visionOffload';
import { createSessionProjectMemoryReader } from './sessionProjectMemory';
import {
  buildAgentSessionBootstrapPrompt,
  createLogFromMessages,
  toCoreMessages,
  type CharacterPromptSnapshot,
} from './promptBuilders';
import type { Lang, Settings, UIMessage } from './types';

function runtimeAgentDefinitions(settings: Settings, definitions: AgentDefinition[]): AgentDefinition[] {
  return definitions.filter(agent => agent.model !== 'mentor' || settings.mentorEnabled).map(agent => {
    if (agent.name !== 'explore' && agent.name !== 'scout') return agent;
    const preferred = agent.name === 'explore' ? settings.exploreModelTier : settings.scoutModelTier;
    const fast = preferred === 'fast' && settings.fastModelEnabled && !!settings.fastModel.trim();
    // An omitted model enables automatic task routing. Pin the user's explicit selection instead.
    const selected = { ...agent, model: fast ? 'fast' : settings.model };
    if (selected.tools && !shouldExposeReadImage(settings, selected.model, fast ? 'fast' : 'primary')) {
      selected.tools = { ...selected.tools };
      delete selected.tools.read_image;
    }
    return selected;
  });
}

function buildToolOutputTruncation(
  settings: Settings,
  workspacePath: string
): ToolOutputTruncationOptions {
  return {
    interceptChars: settings.toolOutputInterceptChars,
    offloadChars: settings.toolOutputOffloadChars,
    offloadPreviewChars: settings.toolOutputPreviewChars,
    middleKeepChars: settings.toolOutputMiddleKeepChars,
    ceilingChars: settings.toolOutputCeilingChars,
    spillToDisk: async (content: string, toolName: string): Promise<string | null> => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const filename = generateToolOutputFilename(toolName);
        const relativePath = `.CodePapr/tool-output/${filename}`;
        await invoke('write_text_file', {
          workspacePath,
          relativePath,
          content,
        });
        return relativePath;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Build a callback that re-renders session bootstrap from MEMORY.md.
 * Used by mid-loop context compaction to refresh memory at epoch boundaries
 * (the epoch resets anyway, so no extra cache break). The fresh bootstrap is
 * used for the compacted epoch itself; the main-thread commit path also writes
 * the refreshed prompt back into the runtime config. Failed reads keep the most
 * recent complete project memory known to this session.
 * Returns null when no bootstrap can be produced.
 */
function buildBootstrapRefresher(
  settings: Settings,
  workspacePath: string,
  sessionId: string,
  runtime: AgentRuntimeConfig
): () => Promise<string | null> {
  const readMemory = createSessionProjectMemoryReader(workspacePath, sessionId, runtime.memorySection);
  const characterPrompt = runtime.characterPrompt ?? null;
  return async () => {
    let bootstrap: string;
    try {
      const memorySection = settings.agentToolProfile === 'minimal' || characterPrompt?.roleplay
        ? undefined
        : await readMemory();
      bootstrap = buildAgentSessionBootstrapPrompt(
        settings,
        workspacePath,
        runtime.skillDefinitions ?? [],
        memorySection,
        undefined,
        runtime.mode ?? 'agent',
        characterPrompt,
      ).trim();
      runtime.memorySection = memorySection;
    } catch (err) {
      console.warn('[agent-factory] epoch Bootstrap 刷新失败，沿用旧版:', err);
      return runtime.sessionBootstrapPrompt?.trim() || null;
    }
    if (!bootstrap) return runtime.sessionBootstrapPrompt?.trim() || null;
    return bootstrap;
  };
}

export interface AgentRuntimeConfig {
  onVisionUsage?: (usage: ICacheStatistics) => void;
  chatTier?: WorkerAgentRuntimeConfig['chatTier'];
  editHistory?: EditHistory;
  rulesSection?: string;
  customPrompt?: string;
  memorySection?: string;
  /** Rendered from the owning session before any asynchronous turn preparation. */
  characterPrompt?: CharacterPromptSnapshot | null;
  /** 仅供 explore/scout 子代理注入（主会话 Bootstrap 已不含 project-graph）。 */
  readProjectGraphSummary?: UiTaskToolContext['readProjectGraphSummary'];
  /** 本回合渲染的会话引导（含 skills/memory/character/custom），优先注入
   *  log[0]；缺省时回退到仅 skills+custom。 */
  sessionBootstrapPrompt?: string;
  /** 语言（Bootstrap 等运行时渲染用）。 */
  lang?: Lang;
  /** 当前工作模式：ask/plan 会在注册层屏蔽变更类工具。缺省 agent。 */
  mode?: PromptMode;
  skillDefinitions?: SkillDefinition[];
  agentDefinitions?: AgentDefinition[];
  mcpToolDefinitions?: IToolDefinition[];
  mcpToolMappings?: Array<{ serverId: string; toolName: string; displayName: string }>;
  onWorkspaceMutated?: (paths?: string[]) => void;
  onStreamSnapshot?: () => void;
  /** PR1（ADR-005）：mid-loop 压缩提交回调，主线程 Store 单事务持久化。 */
  onMidLoopCompactionCommit?: (commit: MidLoopCompactionCommit) => Promise<void> | void;
}

class _MainThreadAgentHandle implements AgentRuntimeHandle {
  private abortController: AbortController | null = null;
  private readonly activeTools = new Set<string>();

  hasInflightToolExecutions() {
    return this.activeTools.size > 0;
  }

  constructor(
    private readonly agent: Agent,
    private readonly usage: Pick<UiTaskToolContext, 'subagentCacheStats'>,
    readonly chatTier?: AgentRuntimeConfig['chatTier'],
  ) {}

  isCrashed(): boolean {
    return false;
  }

  async chat(
    userInput: string,
    onStreamEvent?: (event: AgentRuntimeStreamEvent) => void,
    images?: IImageContent[],
    userMessageId?: string
  ): Promise<IAgentResponse> {
    this.abortController = new AbortController();
    try {
      bindWorkspaceFileTurn(this.agent.getSession().toolRegistry, this.abortController.signal);
      const response = await this.agent.chat(
        userInput,
        (event) => {
          if (event.type === 'tool-call-start') this.activeTools.add(event.toolCallId);
          if (event.type === 'tool-call-end') this.activeTools.delete(event.toolCallId);
          onStreamEvent?.(withSubagentUsage(event, this.usage.subagentCacheStats));
        },
        images,
        this.abortController.signal,
        userMessageId
      );
      const subStats = this.usage.subagentCacheStats;
      if (subStats) response.subagentCacheStatsByTier = subStats;
      return response;
    } finally {
      // The main-thread registry persists across turns, unlike a Worker request.
      this.activeTools.clear();
      this.usage.subagentCacheStats = undefined;
      this.abortController = null;
    }
  }

  getSession(): { logStore: AppendOnlyLog } {
    return this.agent.getSession();
  }

  cancel(): void {
    this.abortController?.abort();
  }

  /** 主线程 agent 无 app-agent 概念：与 cancel() 等价。 */
  cancelSession(): void {
    this.cancel();
  }

  destroy(): void {
    this.cancel();
  }

  runAppAgent(): Promise<never> {
    return Promise.reject(new Error('App Agent is only available in Worker mode'));
  }

  cancelAppAgent(): void {
    // Main-thread agent doesn't support app agents
  }
}

export interface AgentSessionParts {
  prefix: ImmutablePrefix;
  log: AppendOnlyLog;
  model: string;
  toolRegistry: ToolRegistry;
  provider: ReturnType<typeof buildProviderInstance>;
  providerName: ReturnType<typeof resolveProviderName>;
  uiTaskToolContext?: UiTaskToolContext;
}

/**
 * 构建主线程子代理执行上下文（UiTaskToolContext），供 task 工具与内部子代理
 * （如 Goal 验收器 verifier）共用。无可用子代理定义时返回 undefined。
 */
export function buildUiTaskToolContext(
  settings: Settings,
  workspacePath: string,
  runtime: AgentRuntimeConfig,
  overrides: Partial<
    Pick<Settings, 'model' | 'thinkingEnabled' | 'thinkingEffort' | 'thinkingBudgetTokens' | 'temperature' | 'maxTokens' | 'systemPrompt'>
  > = {},
  sessionId?: string,
): UiTaskToolContext | undefined {
  if (!runtime.agentDefinitions || runtime.agentDefinitions.length === 0) {
    return undefined;
  }
  const mode: PromptMode = runtime.mode ?? 'agent';

  const baseModel = (runtime.chatTier && runtime.chatTier !== 'primary' ? settings.model : overrides.model ?? settings.model).trim();
  const availableAgents = runtimeAgentDefinitions(settings, runtime.agentDefinitions);
  if (availableAgents.length === 0) {
    return undefined;
  }

  return {
    workspacePath,
    sessionId,
    sessionConfig: (tier, runId, onUsage) => buildSubagentContext(settings, tier, runId, sessionId, runtime.lang, onUsage),
    baseModel,
    fastModelEnabled: settings.fastModelEnabled,
    fastModel: settings.fastModel,
    maxToolRounds: settings.maxToolRounds,
    rulesSection: runtime.rulesSection ?? '',
    // Character persona is for the primary agent talking to the user.
    // Explore/scout must stay neutral workers; the main agent can still
    // present their results in character.
    customPrompt: runtime.customPrompt ?? settings.systemPrompt,
    memorySection: runtime.memorySection,
    readProjectGraphSummary: runtime.readProjectGraphSummary,
    lang: runtime.lang ?? settings.lang,
    skillDefinitions: runtime.skillDefinitions ?? [],
    agents: availableAgents,
    mentor: {
      enabled: settings.mentorEnabled,
      model: settings.mentorModel,
      ...resolveMentorProviderRoute(settings),
      extraHeaders: settings.mentorExtraHeaders,
      requestBodyOverrides: settings.mentorRequestBodyOverrides,
      maxTokens: settings.mentorMaxTokens,
      maxConsultations: settings.maxMentorConsultations,
      thinkingEnabled: settings.mentorThinkingEnabled,
      thinkingEffort: settings.mentorThinkingEffort,
      thinkingBudgetTokens: settings.mentorThinkingBudgetTokens,
      thinkingPayload: settings.mentorThinkingPayload,
    },
    multimodalEnabled: shouldExposeReadImage(settings, baseModel),
    readImageEnabledForModel: (model, tier) => shouldExposeReadImage(settings, model, tier),
    transformToolResultForModel: (result, model, tier, signal) =>
      replaceImagesInToolResult(result, settings, model, tier, signal, runtime.onVisionUsage),
    toolOutputTruncation: buildToolOutputTruncation(settings, workspacePath),
    thinkingEnabled: settings.thinkingEnabled,
    reasoningEffort: settings.thinkingEffort,
    thinkingBudgetTokens: settings.thinkingBudgetTokens,
    thinkingPayload: settings.thinkingPayload,
    editHistory: runtime.editHistory,
    onWorkspaceMutated: runtime.onWorkspaceMutated,
    exploreTopP: settings.exploreTopP,
    exploreMaxTokens: settings.exploreMaxTokens,
    exploreThinkingEnabled: settings.exploreThinkingEnabled,
    exploreTemperature: settings.exploreTemperature,
    exploreMaxToolRounds: settings.exploreMaxToolRounds,
    exploreMaxDepth: settings.exploreMaxDepth,
    scoutTopP: settings.scoutTopP,
    scoutMaxTokens: settings.scoutMaxTokens,
    scoutThinkingEnabled: settings.scoutThinkingEnabled,
    scoutTemperature: settings.scoutTemperature,
    scoutMaxToolRounds: settings.scoutMaxToolRounds,
    scoutMaxDepth: settings.scoutMaxDepth,
    graphToolTimeoutMs: settings.graphToolTimeoutMs,
    mode,
  };
}

function chatParameters(
  settings: Settings,
  overrides: Partial<Settings>,
  tier: AgentRuntimeConfig['chatTier'],
) {
  const profile = chatProfileOverride(settings, tier);
  return {
    temperature: overrides.temperature ?? profile?.temperature ?? settings.temperature,
    topP: profile?.topP ?? settings.topP,
    maxTokens: overrides.maxTokens ?? profile?.maxTokens ?? settings.maxTokens,
    thinkingEnabled: overrides.thinkingEnabled ?? profile?.thinkingEnabled ?? settings.thinkingEnabled,
    reasoningEffort: overrides.thinkingEffort ?? profile?.thinkingEffort ?? settings.thinkingEffort,
    thinkingBudgetTokens: overrides.thinkingBudgetTokens ?? profile?.thinkingBudgetTokens ?? settings.thinkingBudgetTokens,
    thinkingPayload: profile?.thinkingPayload ?? settings.thinkingPayload,
  };
}

/**
 * 组装会话的「前缀 + 日志 + 工具」（系统提示词、工具定义、会话引导、历史消息），
 * 与真实发送共用同一份逻辑。既用于创建主线程 Agent，也用于按需重建上下文快照
 * （computeContextSnapshot），保证两者组装结果一致。
 */
export function buildAgentSessionParts(
  settings: Settings,
  sessionId: string,
  workspacePath: string,
  messages: UIMessage[] = [],
  overrides: Partial<
    Pick<Settings, 'model' | 'thinkingEnabled' | 'thinkingEffort' | 'thinkingBudgetTokens' | 'temperature' | 'maxTokens' | 'systemPrompt'>
  > = {},
  runtime: AgentRuntimeConfig = {}
): AgentSessionParts {
  const mode: PromptMode = runtime.mode ?? 'agent';
  const toolRegistry = isReadOnlyMode(mode)
    ? new FilteringToolRegistry(allowToolForReadOnlyMode, readOnlyModeBlockMessage)
    : new ToolRegistry();
  const sessionBootstrapPrompt =
    runtime.sessionBootstrapPrompt ??
    buildAgentSessionBootstrapPrompt(
      settings,
      workspacePath,
      runtime.skillDefinitions ?? [],
      undefined,
      undefined,
      runtime.mode ?? 'agent',
      runtime.characterPrompt ?? null,
    );
  const composedSystemPrompt = (overrides.systemPrompt ?? settings.systemPrompt).trim();
  const currentModel = (overrides.model ?? settings.model).trim();
  registerWorkspaceTools(toolRegistry, workspacePath, runtime.editHistory, runtime.onWorkspaceMutated, {
    graphOutputChars: Math.min(settings.toolOutputInterceptChars, settings.toolOutputCeilingChars),
    disableWebSearchTools: mcpSearchHidesNativeWeb(settings.mcp, settings.agentToolProfile),
    multimodalEnabled: shouldExposeReadImage(settings, currentModel, runtime.chatTier),
    mode,
    sessionId,
  });
  registerMediaTool(toolRegistry, workspacePath, mode, mode === 'agent' ? resolveMediaProvider(settings) : null);
  const originalExecute = toolRegistry.execute.bind(toolRegistry);
  toolRegistry.execute = async (name, args, execContext) => {
    const result = await originalExecute(name, args, execContext);
    return replaceImagesInToolResult(result, settings, currentModel, runtime.chatTier, execContext?.signal, runtime.onVisionUsage);
  };

  // TodoList 工具：主 Agent 的"短期工作记忆"，与 task 工具正交协作
  // 极简工具面：todo/memory/MCP 不在 allowlist，直接不注册（handler 物理缺失，
  // 幻觉调用报 unknown tool；prompt 层由 buildMinimalToolSurfaceSection 说明）。
  const minimalSurface = settings.agentToolProfile === 'minimal';
  if (!minimalSurface) {
    registerTodoListTools(toolRegistry, sessionId);

    registerMcpTools(toolRegistry, settings.mcp, runtime.mcpToolDefinitions ?? [], runtime.mcpToolMappings, workspacePath);
  }

  const uiTaskToolContext = buildUiTaskToolContext(settings, workspacePath, runtime, overrides, sessionId);
  if (uiTaskToolContext && !minimalSurface) {
    registerUiTaskTool(toolRegistry, uiTaskToolContext);
  }

  // mode 过滤（registerWorkspaceTools 内 hideFromLlm + ask 的 FilteringToolRegistry）
  // 已生效；此处叠加 profile → 最终 mode ∩ profile（顺序：先 mode 再 profile）。
  applyMinimalToolProfile(toolRegistry, settings.agentToolProfile);

  const baseModel = currentModel;
  const route = resolveChatProviderRoute(settings, runtime.chatTier);
  const provider = buildProviderInstance(route, sessionId);
  const providerName = route.provider;

  const prefix = new ImmutablePrefix({
    systemPrompt: composedSystemPrompt,
    tools: toolRegistry.getLlmTools(),
    model: baseModel,
    parameters: chatParameters(settings, overrides, runtime.chatTier),
  });
  const log = createLogFromMessages(sessionId, messages, sessionBootstrapPrompt, {
    omitImages: !modelSupportsVision(settings, baseModel, runtime.chatTier),
  });
  return { prefix, log, model: baseModel, toolRegistry, provider, providerName, uiTaskToolContext };
}

/**
 * 显式创建主线程 Agent（无 Worker / sidecar）。用作隔离运行时反复崩溃后的
 * 降级兜底。代价是重活会阻塞 UI 线程，仅作应急路径。
 */
export function createMainThreadAgent(
  settings: Settings,
  sessionId: string,
  workspacePath: string,
  messages: UIMessage[] = [],
  overrides: Partial<
    Pick<Settings, 'model' | 'thinkingEnabled' | 'thinkingEffort' | 'thinkingBudgetTokens' | 'temperature' | 'maxTokens' | 'systemPrompt'>
  > = {},
  runtime: AgentRuntimeConfig = {}
): AgentRuntimeHandle {
  return _createLocalAgent(settings, sessionId, workspacePath, messages, overrides, runtime);
}

function _createLocalAgent(
  settings: Settings,
  sessionId: string,
  workspacePath: string,
  messages: UIMessage[] = [],
  overrides: Partial<
    Pick<Settings, 'model' | 'thinkingEnabled' | 'thinkingEffort' | 'thinkingBudgetTokens' | 'temperature' | 'maxTokens' | 'systemPrompt'>
  > = {},
  runtime: AgentRuntimeConfig = {}
): AgentRuntimeHandle {
  const parts = buildAgentSessionParts(settings, sessionId, workspacePath, messages, overrides, runtime);
  const session = new Session({
    sessionId,
    prefix: parts.prefix,
    toolRegistry: parts.toolRegistry,
    log: parts.log,
  });
  // 即使没有可调用的 task 子代理，独立的摘要模型也可能产生用量。
  const usage: Pick<UiTaskToolContext, 'subagentCacheStats'> = parts.uiTaskToolContext ?? {};
  return new _MainThreadAgentHandle(new Agent({
    session,
    requestContext: 'snapshot',
    provider: parts.provider,
    providerName: parts.providerName,
    requestBuilder: new RequestBuilder(),
    cacheValidator: new CacheValidator(),
    maxToolRounds: settings.maxToolRounds,
    // task 工具（子代理）内部有自己的 20 分钟墙钟预算（SUBAGENT_WALL_CLOCK_TIMEOUT_MS）：
    // 父级默认 270s 超时会在子代理预算到期前掐断 promise（且不取消子代理），
    // 必须把 task 的超时对齐到子代理预算。其余读写/命令类工具同样用
    // PERMISSION_WAITING_TOOL_TIMEOUTS（bash 等为无限等待 + 由 IPC/命令侧
    // 各自超时控制），否则主线程兜底路径上 bash 命令 >270s 会被父级超时掐断。
    toolTimeouts: {
      ...PERMISSION_WAITING_TOOL_TIMEOUTS,
      graph: settings.graphToolTimeoutMs,
      task: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
    },
    toolOutputTruncation: buildToolOutputTruncation(settings, workspacePath),
    toolContextConfig: buildToolContextConfig(settings),
    contextCompaction: createContextCompactionHandler(
      chatCompactionSettings(settings, chatProfileOverride(settings, runtime.chatTier)?.maxContextTokens),
      parts.providerName,
      sessionId,
      buildBootstrapRefresher(settings, workspacePath, sessionId, runtime),
      undefined,
      runtime.onMidLoopCompactionCommit,
      undefined,
      (tier, stats) => addTierUsage(usage.subagentCacheStats ??= {}, tier, stats)
    ),
  }), usage, runtime.chatTier);
}

export function createAgent(
  settings: Settings,
  sessionId: string,
  workspacePath: string,
  messages: UIMessage[] = [],
  overrides: Partial<
    Pick<Settings, 'model' | 'thinkingEnabled' | 'thinkingEffort' | 'thinkingBudgetTokens' | 'temperature' | 'maxTokens' | 'systemPrompt'>
  > = {},
  runtime: AgentRuntimeConfig = {}
): AgentRuntimeHandle {
  const { onWorkspaceMutated } = runtime;
  const baseModel = (overrides.model ?? settings.model).trim();
  const systemPrompt = (overrides.systemPrompt ?? settings.systemPrompt).trim();
  const sessionBootstrapPrompt =
    runtime.sessionBootstrapPrompt ??
    buildAgentSessionBootstrapPrompt(
      settings,
      workspacePath,
      runtime.skillDefinitions ?? [],
      undefined,
      undefined,
      runtime.mode ?? 'agent',
      runtime.characterPrompt ?? null,
    );

  try {
    const useSidecar = !IS_LITE && shouldUseSidecarAgentRuntime();
    if (useSidecar || shouldUseWorkerAgentRuntime()) {
      const provider = resolveProviderName(settings);
      return new WorkerBackedAgent({
        sessionId,
        workspacePath,
        initialMessages: toCoreMessages(messages, sessionBootstrapPrompt, {
          omitImages: !modelSupportsVision(settings, baseModel, runtime.chatTier),
        }),
        settings: toWorkerAgentSettings(settings),
        mediaProvider: (runtime.mode ?? 'agent') === 'agent' ? resolveMediaProvider(settings) : null,
        providerName: provider,
        model: baseModel,
        systemPrompt,
        parameters: {
          ...chatParameters(settings, overrides, runtime.chatTier),
          maxContextTokens: chatProfileOverride(settings, runtime.chatTier)?.maxContextTokens,
        },
        exposeReadImage: shouldExposeReadImage(settings, baseModel, runtime.chatTier),
        transformToolResult: (result, context) => replaceImagesInToolResult(
          result, settings, baseModel, context.modelTier ?? runtime.chatTier, context.signal,
          context.appAccess ? undefined : runtime.onVisionUsage,
        ),
        runtime: {
          chatTier: runtime.chatTier,
          editHistory: runtime.editHistory,
          rulesSection: runtime.rulesSection,
          customPrompt: runtime.customPrompt ?? settings.systemPrompt,
          memorySection: runtime.memorySection,
          lang: runtime.lang ?? settings.lang,
          mode: runtime.mode,
          skillDefinitions: runtime.skillDefinitions,
          mcpToolDefinitions: runtime.mcpToolDefinitions,
          mcpToolMappings: runtime.mcpToolMappings,
          agentDefinitions: runtime.agentDefinitions
            ? runtimeAgentDefinitions(settings, runtime.agentDefinitions) : undefined,
          onWorkspaceMutated,
        },
        onStreamSnapshot: runtime.onStreamSnapshot,
        onRefreshBootstrap: buildBootstrapRefresher(settings, workspacePath, sessionId, runtime),
        onMidLoopCompactionCommit: runtime.onMidLoopCompactionCommit,
        ...(useSidecar
          ? { transport: new SidecarTransport({ onWorkspaceMutated }) }
          : {}),
      });
    }
  } catch (e) {
    console.warn('[Agent] Isolated runtime init failed, falling back to main-thread agent:', e);
  }

  return _createLocalAgent(settings, sessionId, workspacePath, messages, overrides, runtime);
}

export function getAgentMessagesSince(
  agent: AgentRuntimeHandle | null,
  startIndex: number | null
): IMessage[] {
  if (startIndex === null || !agent || typeof agent.getSession !== 'function') {
    return [];
  }

  const session = agent.getSession?.();
  const logStore = session?.logStore;
  if (!logStore || typeof logStore.getMessagesSince !== 'function') {
    return [];
  }

  return logStore.getMessagesSince(startIndex);
}
