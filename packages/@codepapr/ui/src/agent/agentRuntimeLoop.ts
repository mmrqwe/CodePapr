import {
  Agent,
  AppendOnlyLog,
  buildSessionBootstrapPrompt,
  buildSkillsSection,
  buildRuntimeSystemPrompt,
  buildRuntimeUserPrompt,
  ImmutablePrefix,
  Session,
  resolveSubagentExecution,
  runSubagentSession,
  ToolRegistry,
  DESKTOP_CONTROL_TOOL_NAME,
  filterToolsForAgent,
  buildTaskToolDefinition,
  MERGE_TOOL_DEFINITIONS,
  type AgentDefinition,
  type SubagentSessionDeps,
  type SubagentSessionResult,
  type ToolOutputTruncationOptions,
  PERMISSION_WAITING_TOOL_TIMEOUTS,
  SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
  withTaskSlot,
  TODO_TOOL_NAME,
} from '@codepapr/core';
import {
  DEFAULT_MAX_TOKENS,
  type ProviderRequestError,
  RequestBuilder,
  CacheValidator,
  setGlobalFetchFn,
} from '@codepapr/api';
import type { IAgentResponse, IChatRequest, IChatResponse, IChatStreamEvent } from '@codepapr/types';
import { addTierUsage, type UsageByTier } from '../utils/agentUsage';
import {
  createAppAgentIdleWindow,
  type AgentWorkerChatPayload,
  type AgentWorkerInitPayload,
  type AgentWorkerToMainMessage,
  type MainToAgentWorkerMessage,
  type MidLoopCompactionCommit,
  type WorkerAgentSettings,
  type WorkerAgentRuntimeConfig,
  type WorkerApiFormat,
  type AppAgentPayload,
  type AppAgentRequestContext,
} from './agentWorkerProtocol';
import { appAgentAccess, selectAppTools } from './appAgentContext';
import { createContextCompactionHandler } from './compactionHandler';
import { buildSubagentContext, buildToolContextConfig } from './subagentContext';
import { createId } from '../utils/createId';
import { createAgentStreamBuffer } from './agentStreamBuffer';
import { setTodoListContext } from '../tools/todoListRegistry';
import {
  CONTEXT_SURFACE_RENDER_VERSION,
} from '../utils/contextSurface';
import type { ContextCompactionIntent } from '@codepapr/types';
import { buildProviderInstance } from '../store/internals/providerFactory';
import { chatCompactionSettings, resolveChatProviderRoute, resolveMentorProviderRoute } from '../store/internals/workerSettings';
import {
  TOOL_IPC_TIMEOUT_MS,
  resolveToolIpcTimeoutMs,
  resolveGraphIpcTimeoutMs,
} from './toolIpcTimeouts';
import type { AgentRuntimeHost } from './agentRuntimeHost';
import { AgentIdleTimeoutError, ChatIdleWatchdog } from './chatIdleWatchdog';
import { RuntimeChatHistory, type ChatLogReservation } from './runtimeChatHistory';
import { RuntimeChatOutput } from './runtimeChatOutput';
import { RuntimeFetchProxy } from './runtimeFetchProxy';

let runtimeHost: AgentRuntimeHost | null = null;

function getRuntimeHost(): AgentRuntimeHost {
  if (!runtimeHost) {
    throw new Error('Agent runtime host has not been started');
  }
  return runtimeHost;
}

interface RequestWaiter<T> {
  requestId: string;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

interface ToolResponseWaiter extends RequestWaiter<unknown> {
  timer?: ReturnType<typeof setTimeout>;
  armTimer: () => void;
}

const toolResponseWaiters = new Map<string, ToolResponseWaiter>();

const sessionAbortControllers = new Map<string, AbortController>();
const appAgentAbortControllers = new Map<string, AbortController>();
const permissionIdleTimers = new Set<() => void>();

const chatHistory = new RuntimeChatHistory(postMessageToMain);

const chatResponseWaiters = new Map<string, RequestWaiter<IChatResponse>>();

let nextChatRequestId = 0;

let nextToolRequestId = 0;

const fetchProxy = new RuntimeFetchProxy(postMessageToMain, notifyCancellation);

const bootstrapResponseWaiters = new Map<string, RequestWaiter<string | null>>();

let nextBootstrapRequestId = 0;

const COMPACTION_COMMIT_TIMEOUT_MS = 60_000;
type CompactionReply = { success: boolean; generation?: number; compactionId?: string; error?: string };
const compactionCommitWaiters = new Map<string, RequestWaiter<CompactionReply>>();
let nextCompactionRequestId = 0;

let permissionWaitActive = false;
const permissionWaitRequests = new Set<string | undefined>();

let legacyAppContext: AgentWorkerInitPayload | undefined;
const appAgentPrefixCache = new Map<string, ImmutablePrefix>();
const APP_AGENT_PREFIX_CACHE_MAX = 32;

function evictPrefixCacheIfNeeded() {
  if (appAgentPrefixCache.size <= APP_AGENT_PREFIX_CACHE_MAX) return;
  const excess = appAgentPrefixCache.size - APP_AGENT_PREFIX_CACHE_MAX;
  const keys = appAgentPrefixCache.keys();
  for (let i = 0; i < excess; i++) {
    const { value: oldest } = keys.next();
    if (!oldest) break;
    appAgentPrefixCache.delete(oldest);
  }
}

async function withIdleTimeout<T>(
  agent: Agent,
  promiseFactory: (notifyActivity: (event?: IChatStreamEvent) => void) => Promise<T>,
  toolIpcTimeoutMs: number,
  lang?: string
): Promise<T> {
  const idleWindow = createAppAgentIdleWindow(toolIpcTimeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectFn: ((err: Error) => void) | undefined;
  let settled = false;

  const armTimer = (event?: IChatStreamEvent) => {
    if (settled) return;
    const timeoutMs = idleWindow(event);
    if (timer !== undefined) clearTimeout(timer);
    if (permissionWaitActive) {
      timer = undefined;
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      if (permissionWaitActive) {
        timer = undefined;
        return;
      }
      settled = true;
      agent.cancel();
      const error = new Error(
        lang === 'zh-TW'
          ? `子代理執行超時（${timeoutMs / 1000} 秒無活動）`
          : lang === 'zh-CN'
          ? `子代理执行超时（${timeoutMs / 1000} 秒无活动）`
          : `Sub-agent execution timed out (no activity for ${timeoutMs / 1000}s)`
      );
      error.name = 'TimeoutError';
      rejectFn?.(error);
    }, timeoutMs);
  };

  try {
    return await new Promise<T>((resolve, reject) => {
      rejectFn = reject;
      permissionIdleTimers.add(armTimer);
      armTimer();

      promiseFactory(armTimer).then(
        (result) => {
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          resolve(result);
        },
        (err) => {
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          reject(err);
        }
      );
    });
  } finally {
    permissionIdleTimers.delete(armTimer);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function postMessageToMain(message: AgentWorkerToMainMessage): void {
  getRuntimeHost().postMessage(message);
}

function notifyCancellation(
  message: Extract<AgentWorkerToMainMessage, { type: 'fetch-cancel' | 'cancel-tool-request' }>,
): void {
  try {
    postMessageToMain(message);
  } catch {
    // The request is already settled locally. A closed host cannot acknowledge it.
    reportDiagnostic(`Failed to deliver ${message.type}`);
  }
}

async function requestToolExecution(
  requestId: string,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number = TOOL_IPC_TIMEOUT_MS,
  toolCallId?: string,
  appAccess?: { network: boolean; workspaceWrite: boolean; allowCodepaprApps?: boolean },
  signal?: AbortSignal,
  modelTier?: WorkerAgentRuntimeConfig['chatTier']
): Promise<unknown> {
  const toolRequestId = `${requestId}:${++nextToolRequestId}`;

  if (signal?.aborted) {
    throw new DOMException('已取消', 'AbortError');
  }

  // 父级取消/工具超时：通知主线程中止正在执行的工具（杀 bash 进程等），
  // 并立即拒绝，避免主线程的工具在后台继续跑完、副作用滞后落地。
  const onAbort = (): void => {
    const waiter = toolResponseWaiters.get(toolRequestId);
    if (!waiter) return;
    toolResponseWaiters.delete(toolRequestId);
    waiter.reject(new DOMException('已取消', 'AbortError'));
    notifyCancellation({ type: 'cancel-tool-request', requestId, toolRequestId });
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const result = new Promise<unknown>((resolve, reject) => {
    const waiter: ToolResponseWaiter = {
      requestId,
      resolve: (value: unknown) => {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        resolve(value);
      },
      reject: (error: Error) => {
        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
        reject(error);
      },
      armTimer: () => {
        if (permissionWaitActive || waiter.timer !== undefined) return;
        waiter.timer = setTimeout(() => {
          toolResponseWaiters.delete(toolRequestId);
          reject(new Error(`工具 IPC 超时: ${toolName} (${timeoutMs / 1000}s)`));
          notifyCancellation({ type: 'cancel-tool-request', requestId, toolRequestId });
        }, timeoutMs);
      },
    };

    toolResponseWaiters.set(toolRequestId, waiter);
    waiter.armTimer();
  });

  try {
    postMessageToMain({
      type: 'tool-request',
      requestId,
      toolRequestId,
      toolName,
      arguments: args,
      ...(modelTier ? { modelTier } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(appAccess ? { appAccess } : {}),
    });

    if (signal?.aborted) onAbort();

    return await result;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // A synchronous transport failure must not leave an armed timeout behind.
    const waiter = toolResponseWaiters.get(toolRequestId);
    if (waiter?.timer !== undefined) clearTimeout(waiter.timer);
    toolResponseWaiters.delete(toolRequestId);
  }
}

function setPermissionWaitActive(waiting: boolean, requestId?: string): void {
  // Desktop WebView permission state has no ID. Hosted tools signal each
  // independent permission request and may have several pending at once.
  if (waiting) permissionWaitRequests.add(requestId);
  else permissionWaitRequests.delete(requestId);
  const next = permissionWaitRequests.size > 0;
  if (permissionWaitActive === next) return;

  permissionWaitActive = next;
  for (const arm of permissionIdleTimers) arm();
  if (next) {
    for (const waiter of toolResponseWaiters.values()) {
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer);
        waiter.timer = undefined;
      }
    }
  } else {
    for (const waiter of toolResponseWaiters.values()) waiter.armTimer();
  }
}

async function _proxyChatRequest(
  requestId: string,
  config: { apiKey: string; baseURL?: string; format: WorkerApiFormat },
  chatRequest: IChatRequest,
): Promise<IChatResponse> {
  const proxyChatId = `${requestId}:chat-${++nextChatRequestId}`;

  const result = new Promise<IChatResponse>((resolve, reject) => {
    chatResponseWaiters.set(proxyChatId, { requestId, resolve, reject });
  });

  postMessageToMain({
    type: 'proxy-chat',
    requestId,
    proxyChatId,
    config,
    chatRequest,
  });

  return await result;
}

const BOOTSTRAP_REFRESH_TIMEOUT_MS = 30_000;

/**
 * Ask the main thread to rebuild the session bootstrap from the fresh
 * MEMORY.md (via the main-thread refresher).
 * Mirrors the proxy-chat request/response pattern. Resolves to the
 * fresh bootstrap string, or null when main has no refresher / empty result.
 * Times out (resolving null) so a stalled refresh never wedges compaction.
 */
async function _refreshBootstrapRequest(requestId: string): Promise<string | null> {
  const bootstrapRequestId = `${requestId}:bootstrap-${++nextBootstrapRequestId}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string | null>((resolve, reject) => {
      bootstrapResponseWaiters.set(bootstrapRequestId, { requestId, resolve, reject });
      timer = setTimeout(() => resolve(null), BOOTSTRAP_REFRESH_TIMEOUT_MS);
      postMessageToMain({ type: 'refresh-bootstrap-request', requestId, bootstrapRequestId });
    });
  } finally {
    clearTimeout(timer);
    bootstrapResponseWaiters.delete(bootstrapRequestId);
  }
}

function intentFromCommit(
  sessionId: string,
  commit: MidLoopCompactionCommit
): ContextCompactionIntent {
  const payload = commit.checkpointMessage.contextCheckpoint;
  return {
    sessionId,
    trigger: payload?.trigger ?? 'token-limit',
    sourceGeneration: typeof payload?.parentGeneration === 'number' ? payload.parentGeneration : null,
    checkpointMessageId: commit.checkpointMessageId,
    sourceMessageIds: commit.sourceMessageIds,
    retainedMessageIds: commit.retainedMessageIds,
    // v4：render_params 恒为禁用常量（prune 层已删除；列保留兼容旧存档）。
    renderParams: {
      pruneParams: {
        enabled: false,
        protectRecentRounds: 0,
        minPrunableChars: 0,
        protectedTools: [],
        placeholder: '',
      },
      renderVersion: CONTEXT_SURFACE_RENDER_VERSION,
    },
    tokenStats: payload?.tokenStats ?? {
      estimatedTokensBefore: 0,
      estimatedTokensAfter: 0,
      sourceTokens: 0,
      checkpointTokens: 0,
    },
    summaryInfo: payload?.summaryInfo ?? { kind: 'local-fallback' },
  };
}

/**
 * ADR-005：mid-loop 压缩提交走 CommitContextCompaction 协议。
 * 主线程校验 + 单事务持久化后应答；失败则本轮不 replaceLog。
 */
async function _commitContextCompactionRequest(
  chatRequestId: string,
  sessionId: string,
  commit: MidLoopCompactionCommit
): Promise<void> {
  const requestId = `${chatRequestId}:compaction-${++nextCompactionRequestId}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await new Promise<CompactionReply>((resolve, reject) => {
      compactionCommitWaiters.set(requestId, { requestId: chatRequestId, resolve, reject });
      timer = setTimeout(() => reject(new Error('压缩提交超时')), COMPACTION_COMMIT_TIMEOUT_MS);
      postMessageToMain({
        type: 'commit-context-compaction',
        chatRequestId,
        request: { requestId, intent: intentFromCommit(sessionId, commit), commit },
      });
    });
    if (!response.success) {
      throw new Error(response.error || '压缩提交失败');
    }
  } finally {
    clearTimeout(timer);
    compactionCommitWaiters.delete(requestId);
  }
}

async function runSubagent(
  requestId: string,
  payload: AgentWorkerChatPayload,
  definition: AgentDefinition,
  prompt: string,
  abortSignal?: AbortSignal,
  onRequestUsage?: SubagentSessionDeps['onRequestUsage'],
): Promise<SubagentSessionResult> {
  const s = payload.settings;

  const exec = resolveSubagentExecution({
    definition,
    // Only the root registry can delegate. The limit counts its parent depth.
    currentDepth: 0,
    taskPrompt: prompt,
    baseModel: payload.runtime.chatTier && payload.runtime.chatTier !== 'primary' ? s.model : payload.model,
    fastModel: s.fastModel,
    fastModelEnabled: s.fastModelEnabled,
    defaultMaxTokens: DEFAULT_MAX_TOKENS,
    globalMaxToolRounds: s.maxToolRounds,
    thinkingFallback: s.thinkingEnabled ?? true,
    reasoningEffort: s.thinkingEffort ?? '',
    thinkingBudgetTokens: s.thinkingBudgetTokens ?? 0,
    thinkingPayload: s.thinkingPayload,
    explore: {
      topP: s.exploreTopP,
      maxTokens: s.exploreMaxTokens,
      thinkingEnabled: s.exploreThinkingEnabled,
      temperature: s.exploreTemperature,
      maxToolRounds: s.exploreMaxToolRounds,
      maxDepth: s.exploreMaxDepth,
    },
    scout: {
      topP: s.scoutTopP,
      maxTokens: s.scoutMaxTokens,
      thinkingEnabled: s.scoutThinkingEnabled,
      temperature: s.scoutTemperature,
      maxToolRounds: s.scoutMaxToolRounds,
      maxDepth: s.scoutMaxDepth,
    },
    mentor: {
      enabled: s.mentorEnabled,
      model: s.mentorModel,
      ...resolveMentorProviderRoute(s),
      ...(s.mentorExtraHeaders ? { extraHeaders: s.mentorExtraHeaders } : {}),
      requestBodyOverrides: s.mentorRequestBodyOverrides,
      maxTokens: s.mentorMaxTokens,
      thinkingEnabled: s.mentorThinkingEnabled,
      thinkingEffort: s.mentorThinkingEffort ?? '',
      thinkingBudgetTokens: s.mentorThinkingBudgetTokens ?? 0,
      thinkingPayload: s.mentorThinkingPayload,
    },
    fallbackApiKey: '',
    fallbackBaseURL: '',
  });
  const registry = createRegistry(requestId, payload, { kind: 'subagent', tier: exec.tier });
  registry.unregister(DESKTOP_CONTROL_TOOL_NAME);
  const tools = filterToolsForAgent(registry.getAll(), definition.tools);

  const runId = createId();
  postMessageToMain({
    type: 'subagent-progress',
    requestId,
    action: 'start',
    runId,
    agent: definition.name,
    prompt,
  });

  try {
    return await runSubagentSession({
      definition,
      prompt,
      workspacePath: payload.workspacePath,
      lang: payload.runtime.lang,
      exec,
      registry,
      tools,
      ...buildSubagentContext(s, exec.tier, runId, payload.sessionId, payload.runtime.lang, onRequestUsage),
      requestBuilder: new RequestBuilder(),
      cacheValidator: new CacheValidator(),
      skillsSection: buildSkillsSection(payload.runtime.skillDefinitions ?? [], payload.runtime.lang),
      customPromptSection: payload.runtime.customPrompt,
      rulesSection: payload.runtime.rulesSection,
      graphToolTimeoutMs: s.graphToolTimeoutMs,
      maxWallClockMs: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
      abortSignal,
      toolOutputTruncation: buildToolOutputTruncation(payload.settings),
      onToolCallEnd: (event) => {
        postMessageToMain({
          type: 'subagent-progress',
          requestId,
          action: 'step',
          runId,
          step: {
            name: event.toolName,
            status: event.success ? 'success' : 'error',
            summary: event.error || event.toolName,
          },
        });
      },
    });
  } finally {
    try {
      postMessageToMain({ type: 'subagent-progress', requestId, action: 'complete', runId });
    } catch {
      // A missing progress update must not turn completed work into a retry.
      reportDiagnostic('Failed to deliver subagent completion');
    }
  }
}

function createRegistry(
  requestId: string,
  payload: AgentWorkerChatPayload,
  owner:
    | { kind: 'chat'; usage: UsageByTier; idle: ChatIdleWatchdog }
    | { kind: 'subagent'; tier: SubagentSessionResult['tier'] },
): ToolRegistry {
  const modelTier = owner.kind === 'subagent' ? owner.tier : undefined;
  const registry = new ToolRegistry();
  const toolIpcTimeoutMs = payload.settings.toolIpcTimeoutMs ?? TOOL_IPC_TIMEOUT_MS;
  // graph 构建可远超默认 IPC 120s：其 Agent 级超时已配置 graphToolTimeoutMs，
  // IPC 层必须同步放宽（否则 120s 定时器先于 Agent 级 600s 开火误杀大仓库构建）。
  const graphIpcTimeoutMs = resolveGraphIpcTimeoutMs(
    toolIpcTimeoutMs,
    payload.settings.graphToolTimeoutMs
  );

  // 工具交给 IPC 超时管理。父回合暂停期间，子代理的 keepalive 不得重新启动空闲计时。
  const runWithActivity = <T>(run: () => Promise<T>): Promise<T> =>
    owner.kind === 'chat' ? owner.idle.waitFor(run) : run();

  for (const tool of payload.toolDefinitions) {
    registry.register(tool, async (args, context) => {
      const timeout =
        tool.name === 'graph'
          ? graphIpcTimeoutMs
          : resolveToolIpcTimeoutMs(tool.name, args, toolIpcTimeoutMs);
      const result = await runWithActivity(() =>
        requestToolExecution(
          requestId,
          tool.name,
          args,
          timeout,
          context?.toolCallId,
          context?.appAccess,
          context?.signal,
          modelTier
        )
      );
      // todo 工具的 handler 在主线程执行（桥接返回完整快照）：把结果镜像进
      // worker 进程注册表，供回合结束守卫读取。worker 无监听器，'none' 通知。
      if (tool.name === TODO_TOOL_NAME) {
        const mirrored = (result as { todoList?: import('@codepapr/types').TodoListContext } | null)
          ?.todoList;
        if (mirrored && Array.isArray(mirrored.tasks)) {
          setTodoListContext(payload.sessionId, mirrored, 'none');
        }
      }
      return result;
    });
  }

  // graph 对主代理软隐藏（不在 payload.toolDefinitions 的主代理 LLM 工具集中），但子代理（如 Explore）
  // 可能经白名单选取它。这里补注册一个代理 handler，使子代理过滤（getAll）与执行可用；主代理前缀用 getLlmTools() 排除。
  if (!registry.has('graph')) {
    const graphDef = MERGE_TOOL_DEFINITIONS.find((t) => t.name === 'graph');
    if (graphDef) {
      registry.register(graphDef, async (args, context) => {
        return await runWithActivity(() =>
          requestToolExecution(
            requestId,
            'graph',
            args,
            graphIpcTimeoutMs,
            context?.toolCallId,
            context?.appAccess,
            context?.signal
          )
        );
      });
      // Soft-hide so the main agent's getLlmTools() excludes graph (matching the
      // main thread's exposeGraphToLlm:false default). Subagents still select it
      // via getAll()+whitelist (filterToolsForAgent), which includes soft-hidden
      // tools.
      registry.softHideFromLlm('graph');
    }
  }

  if (
    owner.kind === 'chat'
    && payload.settings.agentToolProfile !== 'minimal'
    && (payload.runtime.agentDefinitions?.length ?? 0) > 0
  ) {
    const definition = buildTaskToolDefinition(payload.runtime.agentDefinitions ?? [], payload.runtime.lang);
    if (!definition) {
      return registry;
    }

    registry.register(definition, async (args, context) => {
      const name = typeof args.agent === 'string' ? args.agent.trim() : '';
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!name) {
        throw new Error('task.agent 必须是子代理名称');
      }
      if (!prompt) {
        throw new Error('task.prompt 不能为空');
      }
      const target = (payload.runtime.agentDefinitions ?? []).find((agent) => agent.name === name);
      if (!target) {
        throw new Error(`未找到子代理: ${name}`);
      }
      if (target.internal) {
        throw new Error(`子代理 "${name}" 是内部代理，不能直接委派`);
      }

      const result = await runWithActivity(() =>
        withTaskSlot(
          () => runSubagent(requestId, payload, target, prompt, context?.signal, (tier, stats) => {
            addTierUsage(owner.usage, tier, stats);
            context?.notifyUsage?.();
          }),
          context?.signal,
          context?.timeoutMs,
        )
      );
      return {
        agent: name,
        content: result.content,
        steps: result.steps,
        __subagentToolInvocations: result.toolInvocations,
      };
    });
  }

  return registry;
}

function buildToolOutputTruncation(s: WorkerAgentSettings): ToolOutputTruncationOptions {
  return {
    interceptChars: s.toolOutputInterceptChars,
    offloadChars: s.toolOutputOffloadChars,
    offloadPreviewChars: s.toolOutputPreviewChars,
    middleKeepChars: s.toolOutputMiddleKeepChars,
    ceilingChars: s.toolOutputCeilingChars,
  };
}

export { appAgentAllowsMcpTool } from './appAgentContext';

function resolveAppAgentTier(settings: WorkerAgentSettings, model: string | undefined) {
  const requested = model?.trim() || settings.appSubAgentModelTier || 'primary';
  const fast = settings.fastModelEnabled && settings.fastModel.trim();
  const mentor = settings.mentorEnabled && settings.mentorModel.trim();
  if (requested === 'primary') return 'primary';
  if (requested === 'fast') return fast ? 'fast' : 'primary';
  if (requested === 'mentor') return mentor ? 'mentor' : 'primary';

  // An explicit ID is safe to route only when it identifies one enabled
  // profile. Two different gateways may serve the exact same model name.
  const ids = { primary: settings.model.trim(), fast, mentor };
  const matches = (['primary', 'fast', 'mentor'] as const).filter(tier => ids[tier] === requested);
  return matches.length === 1 ? matches[0] : undefined;
}

async function handleRunAppAgent(
  payload: AppAgentPayload,
  requestId: string,
  signal: AbortSignal,
  owner: AgentWorkerInitPayload | AppAgentRequestContext | undefined,
): Promise<void> {
  if (!owner) {
    postMessageToMain({
      type: 'app-agent-error',
      requestId,
      error: 'No LLM settings available. Open a chat session first.',
    });
    return;
  }

  const { settings, runtime } = owner;
  const access = appAgentAccess(payload);
  /** app 沙箱访问档：主线程执行 bash 等工具时按此构建沙箱（网络/写按轴收窄）。
   *  write/edit/patch 在 local=write 时直接写项目文件（与主 agent 同权，主线程自带路径校验），
   *  不再重定向到 app sandbox 目录。 */
  const appAccess = { network: access.network, workspaceWrite: access.local === 'write', allowCodepaprApps: true };

  const toolIpcTimeoutMs = settings.toolIpcTimeoutMs ?? TOOL_IPC_TIMEOUT_MS;
  const tier = resolveAppAgentTier(settings, payload.model);
  if (!tier) {
    postMessageToMain({
      type: 'app-agent-error', requestId, errorName: 'ModelError',
      error: settings.lang === 'zh-CN' ? '模型名称未知或匹配多个配置，请指定 primary、fast 或 mentor。'
        : settings.lang === 'zh-TW' ? '模型名稱未知或符合多個設定，請指定 primary、fast 或 mentor。'
        : 'Unknown or ambiguous model. Specify primary, fast or mentor.',
    });
    return;
  }
  const isMentor = tier === 'mentor';
  const isFast = tier === 'fast';

  // A running tool counts as activity for the idle watchdog. notifyActivity
  // only exists once agent.chat starts, so bridge it through a mutable ref.
  let toolActivity: (() => void) | null = null;

  const registry = new ToolRegistry();
  for (const tool of selectAppTools(owner, payload)) {
    registry.register(tool, async (args, context) => {
      toolActivity?.();
      try {
        return await requestToolExecution(
          requestId,
          tool.name,
          args,
          resolveToolIpcTimeoutMs(tool.name, args, toolIpcTimeoutMs),
          context?.toolCallId,
          appAccess,
          context?.signal,
          tier
        );
      } finally {
        toolActivity?.();
      }
    });
  }

  let systemPrompt = payload.systemPrompt || 'You are a helpful assistant.';
  const workspacePath = payload.workspacePath || owner.workspacePath;

  const extraSections: string[] = [systemPrompt];
  const ctx = payload.inheritContext;
  if (ctx?.projectRules && runtime.rulesSection) {
    extraSections.push(runtime.rulesSection);
  }

  if (workspacePath) {
    const enrichedPrompt = buildRuntimeSystemPrompt({
      mode: 'agent',
      workspacePath,
      lang: settings.lang,
      extraSections,
      toolNames: registry.getAll().map(t => t.name),
      subagent: true,
    });
    if (enrichedPrompt.trim()) {
      systemPrompt = enrichedPrompt;
    }
  }

  const model = isMentor ? settings.mentorModel.trim()
    : isFast ? settings.fastModel.trim() : settings.model;
  // Concurrent runs of the same app need distinct gateway sessions, even within one millisecond.
  const appAgentSessionId = `app-agent-${payload.appId}-${createId()}`;
  const route = resolveChatProviderRoute(settings, tier);
  const agentProvider = buildProviderInstance(route, appAgentSessionId);
  const agentProviderName = route.provider;

  const maxToolRounds = Math.min(
    payload.maxToolRounds ?? settings.appSubAgentMaxToolRounds,
    settings.appSubAgentMaxToolRounds,
    settings.maxToolRounds
  );
  const parameters = {
    temperature: 0.5,
    topP: 0.9,
    maxTokens: isMentor ? (settings.mentorMaxTokens ?? 10000) : settings.maxTokens,
    thinkingEnabled: isMentor ? (settings.mentorThinkingEnabled ?? false) : settings.appSubAgentThinkingEnabled,
    // 强度继承：mentor 模型用 mentor 强度，否则跟随主模型强度
    ...(isMentor
      ? { reasoningEffort: settings.mentorThinkingEffort ?? '' }
      : { reasoningEffort: settings.thinkingEffort ?? '' }),
    ...(isMentor
      ? { thinkingBudgetTokens: settings.mentorThinkingBudgetTokens ?? 0 }
      : { thinkingBudgetTokens: settings.thinkingBudgetTokens ?? 0 }),
    thinkingPayload: isMentor
      ? settings.mentorThinkingPayload
      : settings.thinkingPayload,
  };

  const log = new AppendOnlyLog(appAgentSessionId);

  if (ctx && (ctx.skills || ctx.customPrompt || ctx.projectMemory)) {
    const skillsSection = ctx.skills
      ? ('skillsSection' in owner ? owner.skillsSection : buildSkillsSection(owner.runtime.skillDefinitions ?? [], settings.lang))
      : undefined;
    const customPromptSection = ctx.customPrompt
      ? (runtime.customPrompt?.trim() || undefined)
      : undefined;
    const memorySection = ctx.projectMemory && settings.agentToolProfile !== 'minimal'
      ? (payload.projectMemorySection?.trim() || undefined)
      : undefined;
    if (skillsSection || customPromptSection || memorySection) {
      const bootstrapPrompt = buildSessionBootstrapPrompt({
        workspacePath,
        lang: settings.lang,
        skillsSection,
        customPromptSection,
        memorySection,
      });
      if (bootstrapPrompt.trim()) {
        await log.append({
          id: `app-agent-bootstrap-${Date.now()}`,
          role: 'assistant',
          content: bootstrapPrompt.trim(),
          timestamp: Date.now(),
          metadata: { sessionBootstrap: true, isPrefixSystem: true },
        });
        signal.throwIfAborted();
      }
    }
  }

  const userPrompt = buildRuntimeUserPrompt({
    mode: 'agent',
    input: payload.task,
    workspacePath,
    lang: settings.lang,
  });

  // Freeze once here instead of in Session. The registry hash includes schemas
  // and descriptions, which can change without a tool being renamed.
  const prefixKey = JSON.stringify([payload.appId, model, registry.freeze(), parameters, systemPrompt]);
  let prefix = appAgentPrefixCache.get(prefixKey);
  if (!prefix) {
    prefix = new ImmutablePrefix({
      systemPrompt,
      tools: registry.getAll(),
      model,
      parameters,
    });
    appAgentPrefixCache.set(prefixKey, prefix);
    evictPrefixCacheIfNeeded();
  }

  const session = new Session({
    sessionId: appAgentSessionId,
    prefix,
    toolRegistry: registry,
    log,
  });

  const agent = new Agent({
    session,
    provider: agentProvider,
    providerName: agentProviderName,
    requestBuilder: new RequestBuilder(),
    cacheValidator: new CacheValidator(),
    maxToolRounds,
    toolTimeouts: { ...PERMISSION_WAITING_TOOL_TIMEOUTS },
    toolOutputTruncation: buildToolOutputTruncation(settings),
    toolContextConfig: buildToolContextConfig(settings),
  });

  const steps: Array<{ name: string; status: string; summary?: string }> = [];

  const stream = createAgentStreamBuffer(event => {
    postMessageToMain({ type: 'app-agent-stream', requestId, event });
  }, 80);

  try {
    const response = await withIdleTimeout(
      agent,
      (notifyActivity) => {
        toolActivity = notifyActivity;
        return agent.chat(userPrompt, (event) => {
          notifyActivity(event);
          stream.push(event);
          if (event.type === 'tool-call-end') {
            steps.push({
              name: event.toolName,
              status: event.success ? 'success' : 'error',
              summary: event.error || event.toolName,
            });
          }
        }, undefined, signal);
      },
      toolIpcTimeoutMs,
      settings.lang
    );
    // Tool cancellation can make Agent.chat return an unfinished response.
    signal.throwIfAborted();
    stream.finish();

    postMessageToMain({
      type: 'app-agent-result',
      requestId,
      content: response.content,
      reasoningContent: response.reasoningContent,
      steps,
    });
  } catch (error) {
    stream.finish();
    throw error;
  }
}

async function handleChat(payload: AgentWorkerChatPayload): Promise<void> {
  // Keep only the warmup fields for legacy callers, never the chat history.
  const { settings, runtime, toolDefinitions, workspacePath } = payload;
  legacyAppContext = { settings, runtime, toolDefinitions, workspacePath };
  appAgentPrefixCache.clear();
  const abortController = new AbortController();
  sessionAbortControllers.set(payload.requestId, abortController);
  const idleTimeoutMs = Math.max(10_000, settings.streamIdleTimeoutMs || 300_000);
  let reserved: ChatLogReservation | undefined;
  let chatTask: Promise<IAgentResponse> | undefined;

  try {
    const subagentUsage: UsageByTier = {};
    const idle = new ChatIdleWatchdog(idleTimeoutMs, () => permissionWaitActive);
    const registry = createRegistry(payload.requestId, payload, { kind: 'chat', usage: subagentUsage, idle });

    reserved = chatHistory.reserve(payload)
      ?? await chatHistory.resync(payload, abortController.signal, idleTimeoutMs);
    const { log: sessionLog, additions } = reserved;
    if (additions?.length) await sessionLog.appendBatch(additions);
    abortController.signal.throwIfAborted();
    const output = new RuntimeChatOutput(sessionLog, payload.captureTranscript, subagentUsage);

    const prefix = new ImmutablePrefix({
      systemPrompt: payload.systemPrompt,
      tools: registry.getLlmTools(),
      model: payload.model,
      parameters: {
        temperature: payload.parameters.temperature,
        topP: payload.parameters.topP,
        maxTokens: payload.parameters.maxTokens,
        thinkingEnabled: payload.parameters.thinkingEnabled,
        reasoningEffort: payload.parameters.reasoningEffort,
        thinkingBudgetTokens: payload.parameters.thinkingBudgetTokens,
        thinkingPayload: payload.parameters.thinkingPayload ?? payload.settings.thinkingPayload,
      },
    });
    const session = new Session({
      sessionId: payload.sessionId,
      prefix,
      toolRegistry: registry,
      log: sessionLog,
    });
    // 播种回合结束守卫的清单镜像：优先用主线程随 chat 帧下发的快照（覆盖
    // worker 重启/上一回合遗留 active 清单的场景），回合内再由 todo 工具结果刷新。
    if (payload.todoSnapshot && Array.isArray(payload.todoSnapshot.tasks)) {
      setTodoListContext(payload.sessionId, payload.todoSnapshot, 'none');
    }
    // Older hosts selected the fast slot by model name alone. Explicit slot
    // selection also supports identical model names and arbitrary model IDs.
    const legacyFast =
      payload.settings.fastModelEnabled &&
      !!payload.settings.fastModel.trim() &&
      payload.model === payload.settings.fastModel.trim() &&
      payload.model !== payload.settings.model.trim();
    const chatRoute = resolveChatProviderRoute(payload.settings, payload.runtime.chatTier ?? (legacyFast ? 'fast' : 'primary'));
    const compaction = createContextCompactionHandler(
      chatCompactionSettings(payload.settings, payload.parameters.maxContextTokens),
      chatRoute.provider,
      payload.sessionId,
      () => _refreshBootstrapRequest(payload.requestId),
      () => abortController.signal,
      async (commit) => {
        await _commitContextCompactionRequest(payload.requestId, payload.sessionId, commit);
        output.committed(commit);
      },
      payload.userMessageId,
      (tier, stats) => addTierUsage(subagentUsage, tier, stats)
    );
    const agent = new Agent({
      session,
      requestContext: payload.requestContext,
      provider: buildProviderInstance({
        ...chatRoute,
        fetchFn: idle.wrapFetch(getRuntimeHost().fetch ?? fetchProxy.fetch),
      }, payload.sessionId),
      providerName: chatRoute.provider,
      requestBuilder: new RequestBuilder(),
      cacheValidator: new CacheValidator(),
      maxToolRounds: payload.settings.maxToolRounds,
      // task 工具（子代理）对齐其内部 20 分钟墙钟预算，避免父级 270s 默认
      // 超时掐断 promise 后子代理仍在后台执行。
      // graph 工具必须显式配置 graphToolTimeoutMs：主代理路径与 subagent 路径
      // 一样走这里注册的 toolTimeouts，否则 graph 实际落到工具 IPC 120s 上限，
      // 大仓库图构建（>2min）会被误杀。默认 600s（settings.graphToolTimeoutMs）。
      toolTimeouts: {
        ...PERMISSION_WAITING_TOOL_TIMEOUTS,
        graph: payload.settings.graphToolTimeoutMs ?? TOOL_IPC_TIMEOUT_MS,
        task: SUBAGENT_WALL_CLOCK_TIMEOUT_MS,
      },
      toolOutputTruncation: buildToolOutputTruncation(payload.settings),
      toolContextConfig: buildToolContextConfig(payload.settings),
      // Summary generation and UI persistence each enforce their own deadlines.
      contextCompaction: {
        ...compaction,
        handler: (...args) => idle.waitFor(() => compaction.handler(...args)),
      },
    });

    let response: IAgentResponse;
    permissionIdleTimers.add(idle.rearm);
    try {
      const chat = () => agent.chat(
        payload.userInput,
        (event) => {
          if (abortController.signal.aborted) return;
          idle.observe(event);
          postMessageToMain({ type: 'stream', requestId: payload.requestId, event: output.event(event) });
        },
        payload.images,
        abortController.signal,
        payload.userMessageId
      );
      response = await idle.run(() => {
        chatTask = chat();
        return chatTask;
      }, () => {
        reserved?.invalidate();
        abortController.abort();
      }, abortController.signal);
    } finally {
      permissionIdleTimers.delete(idle.rearm);
    }

    // cancel-session already acknowledged this request. A tool can finish by
    // returning partial content after cancellation. Never publish it as success.
    if (abortController.signal.aborted) return;
    postMessageToMain(output.result(payload.requestId, response));
  } catch (error) {
    // An unrelated AbortError still needs a terminal reply to the host.
    if (!abortController.signal.aborted || error instanceof AgentIdleTimeoutError) throw error;
  } finally {
    reserved?.release(abortController.signal.aborted ? chatTask : undefined);
    if (sessionAbortControllers.get(payload.requestId) === abortController) {
      sessionAbortControllers.delete(payload.requestId);
    }
  }
}

function reportDiagnostic(message: string, detail?: string): void {
  try {
    postMessageToMain({ type: 'worker-diagnostic', message, detail });
  } catch {
    // worker already shutting down — nothing to do
  }
}

function settleRequestWaiters<T extends { requestId: string }>(
  waiters: Map<string, T>, requestId: string, settle: (waiter: T) => void,
): void {
  for (const [id, waiter] of waiters) {
    if (waiter.requestId !== requestId) continue;
    waiters.delete(id);
    settle(waiter);
  }
}

function dispatchWorkerMessage(message: MainToAgentWorkerMessage): void {
  // harness/* 帧由 sidecar mediator 消费，绝不应到达循环；防御性忽略，
  // 避免未知类型落入尾部的 chat 分支。
  if (
    message.type === 'harness/ping'
    || message.type === 'harness/init'
    || message.type === 'harness/run'
    || message.type === 'harness/memory-response'
  ) {
    return;
  }

  if (message.type === 'ping') {
    postMessageToMain({ type: 'pong' });
    return;
  }

  if (message.type === 'permission-wait') {
    setPermissionWaitActive(message.waiting, message.requestId);
    return;
  }

  if (message.type === 'cancel-session') {
    const controller = sessionAbortControllers.get(message.requestId);
    if (controller) {
      controller.abort();
    }

    // A request ID can contain ':' itself. Cancelling 'run' must not reject 'run:app'.
    const reason = new DOMException('Session was cancelled', 'AbortError');
    settleRequestWaiters(toolResponseWaiters, message.requestId, waiter => waiter.reject(reason));
    settleRequestWaiters(chatResponseWaiters, message.requestId, waiter => waiter.reject(reason));
    settleRequestWaiters(bootstrapResponseWaiters, message.requestId, waiter => waiter.resolve(null));
    settleRequestWaiters(compactionCommitWaiters, message.requestId, waiter => waiter.reject(reason));

    postMessageToMain({
      type: 'cancelled',
      requestId: message.requestId,
    });
    return;
  }

  if (message.type === 'cancel-app-agent') {
    const controller = appAgentAbortControllers.get(message.requestId);
    if (controller) {
      controller.abort();
    }
    return;
  }

  if (message.type === 'full-sync-response') {
    chatHistory.accept(message);
    return;
  }

  if (message.type === 'tool-response') {
    const waiter = toolResponseWaiters.get(message.payload.toolRequestId);
    if (!waiter || waiter.requestId !== message.payload.requestId) {
      return;
    }

    toolResponseWaiters.delete(message.payload.toolRequestId);
    if (message.payload.success) {
      waiter.resolve(message.payload.result);
    } else {
      waiter.reject(new Error(message.payload.error || '工具执行失败'));
    }
    return;
  }

  if (message.type === 'proxy-chat-response') {
    const waiter = chatResponseWaiters.get(message.proxyChatId);
    if (!waiter) {
      return;
    }
    chatResponseWaiters.delete(message.proxyChatId);
    if (message.success && message.result) {
      waiter.resolve(message.result);
    } else {
      waiter.reject(new Error(message.error || 'Chat proxy failed'));
    }
    return;
  }

  if (message.type === 'refresh-bootstrap-response') {
    const waiter = bootstrapResponseWaiters.get(message.bootstrapRequestId);
    if (!waiter) {
      return;
    }
    bootstrapResponseWaiters.delete(message.bootstrapRequestId);
    if (message.success) {
      waiter.resolve(message.bootstrap ?? null);
    } else {
      waiter.reject(new Error(message.error || 'Bootstrap refresh failed'));
    }
    return;
  }

  if (message.type === 'commit-context-compaction-response') {
    const waiter = compactionCommitWaiters.get(message.requestId);
    if (!waiter) {
      return;
    }
    compactionCommitWaiters.delete(message.requestId);
    waiter.resolve({
      success: message.success,
      generation: message.generation,
      compactionId: message.compactionId,
      error: message.error,
    });
    return;
  }

  if (message.type === 'fetch-response-start' || message.type === 'fetch-response-chunk'
    || message.type === 'fetch-response-end' || message.type === 'fetch-response-error') {
    fetchProxy.accept(message);
    return;
  }

  if (message.type === 'init') {
    legacyAppContext = message.payload;
    return;
  }

  if (message.type === 'run-app-agent') {
    // A cancel frame can arrive in the same read, while bootstrap memory is
    // still being appended. Register before the first asynchronous step.
    const { requestId, payload } = message;
    const controller = new AbortController();
    appAgentAbortControllers.set(requestId, controller);
    void handleRunAppAgent(payload, requestId, controller.signal, message.context ?? legacyAppContext).catch((error) => {
      postMessageToMain({
        type: 'app-agent-error',
        requestId,
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : undefined,
      });
    }).finally(() => {
      if (appAgentAbortControllers.get(requestId) === controller) appAgentAbortControllers.delete(requestId);
    });
    return;
  }

  void handleChat(message.payload).catch((error) => {
    const errorName = error instanceof Error ? error.name : undefined;
    // Bundlers can rename constructors. Error.name also survives a wrapped subagent error.
    const providerError = errorName === 'ProviderRequestError' ? error as ProviderRequestError : undefined;
    const errorDetails = providerError
      ? {
          provider: providerError.provider,
          status: providerError.status,
          requestId: providerError.requestId,
          responseBody: providerError.responseBody,
          retriable: providerError.retriable,
          attempts: providerError.attempts,
          maxRetries: providerError.maxRetries,
        }
      : undefined;
    postMessageToMain({
      type: 'error',
      requestId: message.payload.requestId,
      error: error instanceof Error ? error.message : String(error),
      errorName,
      errorDetails,
    });
  });
}

export function startAgentRuntime(host: AgentRuntimeHost): void {
  if (runtimeHost) {
    throw new Error('Agent runtime host already started');
  }
  runtimeHost = host;
  setGlobalFetchFn(host.fetch ?? fetchProxy.fetch);
  host.installFatalHandlers?.(reportDiagnostic);
  host.subscribe((message) => {
    try {
      dispatchWorkerMessage(message);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      reportDiagnostic(`onmessage handler failed: ${errorMessage}`, errorStack);
      try {
        if (message.type === 'chat') {
          postMessageToMain({
            type: 'error',
            requestId: message.payload.requestId,
            error: `Worker message handler failed: ${errorMessage}`,
            errorName: error instanceof Error ? error.name : undefined,
          });
        } else if (message.type === 'run-app-agent') {
          postMessageToMain({
            type: 'app-agent-error',
            requestId: message.requestId,
            error: `Worker message handler failed: ${errorMessage}`,
            errorName: error instanceof Error ? error.name : undefined,
          });
        }
      } catch {
        // posting failed too — the diagnostic above is the last record
      }
    }
  });
}
