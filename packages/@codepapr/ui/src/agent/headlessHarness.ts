/**
 * Headless harness mediator（外部 CLI / 评测机路径）。
 *
 * 职责（对应 CLI 运行时对等方案 §3-§5）：
 *  1. 吃 `harness/init`：在 **sidecar 进程内**用桌面同源装配逻辑构造
 *     init/chat payload——settings（DEFAULT_SETTINGS + CLI 覆盖 →
 *     toWorkerAgentSettings）、工具定义（headlessToolCatalog，core 同源
 *     可见性规则）、runtime 系统提示词（utils/runtimeSystemPrompt 同一
 *     函数）、session bootstrap（core buildSessionBootstrapPrompt）。
 *  2. 吃 `harness/run`：合成与桌面逐字节同构的 `chat` 帧喂给同一个
 *     Agent 循环（agentRuntimeLoop），CLI 不再维护第二套帧/工具/提示词。
 *  3. 出站帧中介：Rust-hosted 工具请求原样透传（server 的
 *     RUST_HOSTED_TOOLS 路径不变）；UI-bound 工具在此按 headless 策略
 *     就地应答——question（auto-default / skip）、todo（内存实现，
 *     core 同源）、ask 模式执行期只读拦截（镜像桌面
 *     FilteringToolRegistry.execute 语义）、其余 UI-bound 一律显式
 *     unsupported 错误（绝不挂到 toolIpcTimeoutMs，避免污染评测 trace）。
 *
 * 安全默认：未收到 harness/init 前本 mediator 完全透传，桌面既有
 * init/chat 路径行为零变化。
 */
import {
  allowToolForReadOnlyMode,
  buildSessionBootstrapPrompt,
  buildMinimalToolSurfaceSection,
  buildSkillsSection,
  clearConsumedImageData,
  applyTodoToolRequest,
  isReadOnlyMode,
  readOnlyModeBlockMessage,
  renderTodoListDigest,
  TODO_CREATE_REJECTED_NOTICE,
} from '@codepapr/core';
import type { IToolDefinition, IMessage, TodoListContext } from '@codepapr/types';
import { parseMcpToolName } from '../utils/mcpTypes';
import { isMemoryFilePath, MEMORY_WRITE_INTERCEPT_NOTE } from '../utils/memoryFile';
import { shouldExposeReadImage } from '../utils/visionRouting';
import { SESSION_BOOTSTRAP_MESSAGE_ID } from '../utils/contextSurface';
import {
  buildEffectiveContextMessages, legacyContextMessages, repairOrphanedToolCalls, toCoreTailMessages,
  type ContextCheckpointPayload, type ContextMessageLike,
} from '../utils/contextCompaction';
import { createId } from '../utils/createId';
import {
  DEFAULT_SETTINGS,
  normalizeCustomSystemPrompt,
} from '../store/internals/defaults';
import {
  resolveWorkerMultimodalEnabled,
  toWorkerAgentSettings,
} from '../store/internals/workerSettings';
import type { Settings } from '../store/internals/types';
import { buildAgentRuntimeSystemPrompt } from '../utils/runtimeSystemPrompt';
import { buildProjectMemoryCompactionMaterial, type GateMessage, type ProjectMemoryScope } from '../utils/memoryGate';
import { createHeadlessMemoryMaintenance, getHeadlessTurnMemory } from './headlessMemoryMaintenance';
import {
  buildHeadlessToolDefinitions,
  HEADLESS_UI_BOUND_EXCLUDED,
} from './headlessToolCatalog';
import {
  HARNESS_PROTOCOL_VERSION,
  type AgentWorkerChatPayload,
  type AgentWorkerToMainMessage,
  type HarnessEventName,
  type HarnessInitPayload,
  type HarnessRunPayload,
  type MainToAgentWorkerMessage,
} from './agentWorkerProtocol';

/** P0 评测边界：即使模型幻觉调用也立即显式失败的工具（除 catalog 排除项）。 */
const ADDITIONAL_UI_BOUND_UNSUPPORTED: ReadonlySet<string> = new Set([
  'workspace_project_graph',
  'workspace_project_diagnostics',
  'ui_task',
]);

function isUnavailableTool(name: string): boolean {
  return HEADLESS_UI_BOUND_EXCLUDED.has(name)
    || ADDITIONAL_UI_BOUND_UNSUPPORTED.has(name)
    || parseMcpToolName(name) !== null;
}

// agent_runtime_tools::should_host_in_rust 将这类写入交给桌面拒绝，CLI 需在本地应答。
const FILE_WRITE_TOOLS = new Set([
  'write', 'edit', 'patch', 'workspace_write_file', 'workspace_apply_patch', 'workspace_apply_diff',
]);

function targetsMemoryFile(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false;
  for (const key of ['relativePath', 'path', 'filePath', 'file_path', 'imagePath', 'image_path', 'file', 'src']) {
    const value = (args as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) {
      return isMemoryFilePath(value.trim().replace(/^(?:\.[/\\])+/, ''));
    }
  }
  return false;
}

export interface HarnessMediatorDeps {
  /** 把帧注入 Agent 循环（等同 stdin 收到该帧）。 */
  deliverToLoop: (message: MainToAgentWorkerMessage) => void;
  /** 直接向 stdout 写帧（不经出站中介，用于 mediator 合成帧）。 */
  emit: (message: AgentWorkerToMainMessage) => void;
}

interface AssembledHarness {
  mode: 'ask' | 'plan' | 'agent';
  settings: Settings;
  workerSettings: AgentWorkerChatPayload['settings'];
  toolDefinitions: IToolDefinition[];
  workspacePath: string;
  systemPrompt: string;
  memorySection?: string | null;
  maintainMemory: boolean;
  rulesSection?: string;
  questionPolicy: NonNullable<NonNullable<HarnessInitPayload['policy']>['question']>;
}

interface SessionMirror {
  /** The raw archive and the independently committed model-visible order. */
  messages: HistoryMessage[];
  contextMessageIds?: string[];
  memorySection?: string;
  todo: TodoListContext | null;
  /** 本 run（= 一次用户回合）的 tasks 创建窗口是否尚未被消耗。 */
  creationOpen: boolean;
  compactionGeneration: number;
}

type ActiveRun = HarnessRunPayload & {
  userMessageId: string;
  projectMemoryScope: ProjectMemoryScope;
  startedAt: number;
};
type HistoryMessage = IMessage & Pick<GateMessage, 'projectMemoryScope' | 'promptContent' |
  'synthetic' | 'hidden' | 'workMode'> & Pick<ContextMessageLike,
  'contextCheckpoint' | 'carryForwardInContext' | 'toolInvocations'>;

function isToolImageMessage(message: HistoryMessage): boolean {
  if (message.role !== 'user') return false;
  if (message.metadata?.toolImage === true) return true;
  const prefix = '[Image from tool ';
  if (!Array.isArray(message.images) || message.images.length === 0
      || !message.content.startsWith(prefix) || !message.content.endsWith(']')) return false;
  const toolName = message.content.slice(prefix.length, -1);
  return toolName.length > 0 && !/[\]\r\n]/.test(toolName);
}

function checkpointPayload(message: HistoryMessage): ContextCheckpointPayload | undefined {
  const payload = message.contextCheckpoint;
  if (message.role === 'assistant' && message.hidden === true && message.synthetic === true
      && Number.isInteger(payload?.version) && typeof payload?.renderedContent === 'string'
      && payload.renderedContent.trim() && typeof payload.generatedAt === 'number'
      && typeof payload.modelName === 'string') {
    return payload;
  }
  return undefined;
}

function modelRow(message: HistoryMessage): IMessage[] {
  const checkpoint = checkpointPayload(message);
  if (checkpoint) return buildEffectiveContextMessages([{ ...message, role: 'assistant', contextCheckpoint: checkpoint }]);
  if (message.role === 'user' && message.metadata?.contextCheckpoint === true) return [message];
  if (message.contextCheckpoint) return [];
  // Desktop execution summaries are hidden in the transcript and explicitly
  // carried forward. Use the same projection as desktop for synthetic assistants.
  if (message.role === 'assistant' && (message.synthetic || (!message.hidden && message.toolInvocations?.length))) {
    return toCoreTailMessages([{ ...message, role: 'assistant' }]);
  }
  if (message.hidden || message.synthetic) return [];
  if (message.role === 'user' && typeof message.promptContent === 'string') {
    return [{ ...message, content: message.promptContent }];
  }
  return ['user', 'assistant', 'tool'].includes(message.role) ? [message] : [];
}

function materializeHistory(mirror: SessionMirror): IMessage[] {
  // Older archives may already contain a structured checkpoint at the retention
  // boundary, even when they have no explicit surface yet.
  if (mirror.contextMessageIds === undefined) {
    const tail = legacyContextMessages(mirror.messages, (row) => !!checkpointPayload(row));
    if (!tail[0]?.contextCheckpoint) return repairOrphanedToolCalls(tail.flatMap(modelRow));
    const rows = tail.map((message) => ({ id: message.id, modelMessages: modelRow(message) }));
    mirror.contextMessageIds = rows.filter((row) => row.modelMessages.length > 0).map((row) => row.id);
    return repairOrphanedToolCalls(rows.flatMap((row) => row.modelMessages));
  }
  const byId = new Map(mirror.messages.map((message) => [message.id, message]));
  return repairOrphanedToolCalls(mirror.contextMessageIds.flatMap((id) => {
    const message = byId.get(id);
    if (!message) throw new Error('Session context refers to a missing archive message');
    return modelRow(message);
  }));
}

function projectedArchiveIds(modelMessages: readonly IMessage[], archive: readonly HistoryMessage[]): string[] {
  const byId = new Set(archive.map((message) => message.id));
  const toolsByAssistant = new Map<string, Map<string, string>>();
  let assistant: IMessage | undefined;
  for (const message of archive) {
    if (message.role === 'assistant') assistant = message;
    else if (message.role !== 'tool') assistant = undefined;
    else if (assistant && message.toolResult && assistant.toolCalls?.some((call) => call.id === message.toolResult?.toolCallId)) {
      const tools = toolsByAssistant.get(assistant.id) ?? new Map<string, string>();
      tools.set(message.toolResult.toolCallId, message.id);
      toolsByAssistant.set(assistant.id, tools);
    }
  }
  const ids = new Set<string>();
  assistant = undefined;
  for (const message of modelMessages) {
    if (message.role === 'assistant') assistant = message;
    else if (message.role !== 'tool') assistant = undefined;
    if (byId.has(message.id) && message.id !== SESSION_BOOTSTRAP_MESSAGE_ID) {
      ids.add(message.id);
    } else if (message.role === 'tool' && message.toolResult && assistant) {
      // Epoch rebuilds can derive tool IDs from their assistant row and call.
      const id = toolsByAssistant.get(assistant.id)?.get(message.toolResult.toolCallId);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

export interface HarnessMediator {
  /** 入站帧：harness/* 消费并返回 true，其余透传给循环。 */
  handleInbound(message: MainToAgentWorkerMessage): boolean;
  /** 出站帧：可吞掉/改写/追加（返回要写出的帧列表）。 */
  handleOutgoing(message: AgentWorkerToMainMessage): AgentWorkerToMainMessage[];
}

export function createHarnessMediator(deps: HarnessMediatorDeps): HarnessMediator {
  let assembled: AssembledHarness | null = null;
  const sessions = new Map<string, SessionMirror>();
  /** harness/run 登记的 requestId→session，供本地应答与历史回写查找。 */
  const requestSessions = new Map<string, ActiveRun>();
  const memory = createHeadlessMemoryMaintenance(deps.emit);

  function requireAssembled(): AssembledHarness {
    if (!assembled) {
      throw new Error('harness/run received before harness/init');
    }
    return assembled;
  }

  function getSession(sessionId: string): SessionMirror {
    let mirror = sessions.get(sessionId);
    if (!mirror) {
      mirror = { messages: [], todo: null, creationOpen: false, compactionGeneration: 0 };
      sessions.set(sessionId, mirror);
    }
    return mirror;
  }

  function sessionIdForRequest(requestId: string): string {
    return requestSessions.get(requestId)?.sessionId ?? '';
  }

  function remember(harness: AssembledHarness, mirror: SessionMirror, content: string | null): void {
    harness.memorySection = content;
    mirror.memorySection = content?.trim() || undefined;
  }

  function buildBootstrap(harness: AssembledHarness, memorySection?: string): string {
    const lang = harness.settings.lang ?? 'zh-CN';
    return buildSessionBootstrapPrompt({
      workspacePath: harness.workspacePath,
      lang,
      skillsSection: buildSkillsSection([], lang),
      memorySection,
      customPromptSection: (harness.settings.systemPrompt ?? '').trim() || undefined,
      toolSurfaceSection: harness.settings.agentToolProfile === 'minimal'
        ? buildMinimalToolSurfaceSection(lang, harness.mode) : undefined,
    });
  }

  function handleInit(payload: HarnessInitPayload): void {
    const mode = payload.mode;
    if (mode !== 'ask' && mode !== 'plan' && mode !== 'agent') {
      throw new Error(`harness mode 非法: ${String(mode)}（仅 ask/plan/agent）`);
    }
    if (requestSessions.size > 0) {
      throw new Error('Wait for the active harness run to finish before reinitializing.');
    }
    const settings: Settings = {
      ...DEFAULT_SETTINGS,
      ...(payload.settingsOverride as Partial<Settings> | undefined),
      systemPrompt: normalizeCustomSystemPrompt(
        payload.systemPromptOverride ??
        (payload.settingsOverride as { systemPrompt?: string } | undefined)?.systemPrompt ??
        DEFAULT_SETTINGS.systemPrompt
      ),
      // The CLI does not register MCP tools. Keep the native web tools available.
      mcp: DEFAULT_SETTINGS.mcp,
      experimentalCharacters: false,
    };
    const workerSettings = toWorkerAgentSettings(settings);
    const lang = settings.lang ?? 'zh-CN';
    const toolDefinitions = buildHeadlessToolDefinitions({
      mode,
      multimodalEnabled:
        resolveWorkerMultimodalEnabled(workerSettings, workerSettings.model)
        || shouldExposeReadImage(settings, settings.model),
      toolProfile: settings.agentToolProfile ?? 'default',
    });
    const systemPrompt = buildAgentRuntimeSystemPrompt(
      settings,
      mode,
      payload.workspacePath,
      payload.rulesSection,
      {
        toolNames: toolDefinitions.map(tool => tool.name),
        memoryEnabled: payload.memoryMaintenance === true,
      }
    );
    if (assembled?.workspacePath !== payload.workspacePath) sessions.clear();
    if (payload.memorySection !== undefined && !payload.memorySection?.trim()) {
      for (const mirror of sessions.values()) mirror.memorySection = undefined;
    }
    const maintainMemory = payload.memoryMaintenance === true && mode !== 'ask'
      && settings.agentToolProfile !== 'minimal';
    assembled = {
      mode,
      settings,
      workerSettings,
      toolDefinitions,
      workspacePath: payload.workspacePath,
      systemPrompt,
      memorySection: payload.memorySection,
      maintainMemory,
      rulesSection: payload.rulesSection,
      questionPolicy: payload.policy?.question ?? { mode: 'skip' },
    };

    deps.deliverToLoop({
      type: 'init',
      payload: {
        settings: workerSettings,
        toolDefinitions,
        workspacePath: payload.workspacePath,
        runtime: {
          mode,
          lang,
          rulesSection: payload.rulesSection,
          customPrompt: (settings.systemPrompt ?? '').trim() || undefined,
        },
      },
    });
    deps.emit({
      type: 'harness-ready',
      requestId: payload.requestId,
      protocolVersion: HARNESS_PROTOCOL_VERSION,
      mode,
      toolNames: toolDefinitions.map((tool) => tool.name),
      ...(maintainMemory ? { memoryMaintenance: true } : {}),
    });
  }

  function handleRun(payload: HarnessRunPayload): void {
    const harness = requireAssembled();
    const mirror = getSession(payload.sessionId);
    // 一次 harness/run = 一个用户回合，开启该回合的 todo 创建窗口。
    mirror.creationOpen = true;
    if (mirror.messages.length === 0 && payload.history && payload.history.length > 0) {
      // Host-restored multi-run history: seed the mirror so this process
      // continues the conversation instead of cold-starting.
      mirror.messages = payload.history.filter(
        (item) => item.id !== SESSION_BOOTSTRAP_MESSAGE_ID
      );
      mirror.contextMessageIds = payload.contextMessageIds ?? undefined;
    }
    const history = payload.captureTranscript || mirror.contextMessageIds !== undefined
      ? clearConsumedImageData(materializeHistory(mirror)) : mirror.messages;
    const lastUser = [...mirror.messages].reverse().find((item) => item.role === 'user' &&
      !item.synthetic && !item.hidden && !item.contextCheckpoint && !item.metadata?.contextCheckpoint && !isToolImageMessage(item));
    const projectMemoryScope = lastUser?.projectMemoryScope === 'roleplay' ? 'roleplay' : 'project';
    const userMessageId = payload.userMessageId ?? createId();
    requestSessions.set(payload.requestId, { ...payload, userMessageId, projectMemoryScope, startedAt: Date.now() });
    const lang = harness.settings.lang ?? 'zh-CN';
    const customPrompt = (harness.settings.systemPrompt ?? '').trim() || undefined;
    const projectMemoryEnabled = projectMemoryScope === 'project' && harness.settings.agentToolProfile !== 'minimal';
    if (projectMemoryEnabled && harness.memorySection !== undefined) {
      mirror.memorySection = harness.memorySection?.trim() || undefined;
    }
    const memorySection = projectMemoryEnabled ? mirror.memorySection : undefined;
    const bootstrapMessage: IMessage = {
      id: SESSION_BOOTSTRAP_MESSAGE_ID,
      role: 'assistant',
      content: buildBootstrap(harness, memorySection),
      timestamp: 1,
      metadata: { sessionBootstrap: true, isPrefixSystem: true },
    };
    deps.deliverToLoop({
      type: 'chat',
      payload: {
        requestId: payload.requestId,
        sessionId: payload.sessionId,
        workspacePath: harness.workspacePath,
        messages: [bootstrapMessage, ...history],
        ...(payload.requestContext ? { requestContext: payload.requestContext } : {}),
        ...(payload.captureTranscript ? { captureTranscript: true } : {}),
        userInput: payload.prompt,
        userMessageId,
        todoSnapshot: mirror.todo ?? null,
        settings: harness.workerSettings,
        providerName: harness.workerSettings.provider,
        model: harness.workerSettings.model,
        systemPrompt: harness.systemPrompt,
        parameters: {
          temperature: harness.settings.temperature,
          topP: harness.settings.topP,
          maxTokens: harness.settings.maxTokens,
          thinkingEnabled: harness.settings.thinkingEnabled,
          reasoningEffort: harness.settings.thinkingEffort,
          thinkingBudgetTokens: harness.settings.thinkingBudgetTokens,
          thinkingPayload: harness.settings.thinkingPayload,
        },
        toolDefinitions: harness.toolDefinitions,
        runtime: {
          mode: harness.mode,
          lang,
          rulesSection: harness.rulesSection,
          customPrompt,
          memorySection,
        },
      },
    });
  }

  function respondTool(
    requestId: string,
    toolRequestId: string,
    success: boolean,
    result?: unknown,
    error?: string
  ): void {
    deps.deliverToLoop({
      type: 'tool-response',
      payload: {
        requestId,
        toolRequestId,
        success,
        ...(result !== undefined ? { result } : {}),
        ...(error !== undefined ? { error } : {}),
      },
    });
  }

  function emitHarnessEvent(
    name: HarnessEventName,
    requestId: string,
    sessionId: string,
    payload: Record<string, unknown>
  ): void {
    deps.emit({ type: 'harness-event', requestId, sessionId, name, payload });
  }

  function handleQuestion(
    message: Extract<AgentWorkerToMainMessage, { type: 'tool-request' }>
  ): void {
    const harness = requireAssembled();
    const { requestId, toolRequestId, arguments: args } = message;
    const sessionId = sessionIdForRequest(requestId);
    const question = typeof args.question === 'string' ? args.question : '';
    const policy = harness.questionPolicy;
    const presetAnswer = policy.answers?.[question];
    const rawOptions = Array.isArray(args.options) ? args.options : [];
    const firstLabel = rawOptions
      .map((item) => (typeof item === 'string'
        ? item.trim()
        : item && typeof item === 'object'
          ? String((item as Record<string, unknown>).label ?? '').trim()
          : ''))
      .find((label) => label.length > 0);
    const answer = presetAnswer ?? firstLabel;
    if (policy.mode === 'auto-default' && answer) {
      respondTool(requestId, toolRequestId, true, {
        question,
        answer,
        source: presetAnswer !== undefined ? 'answers-file' : 'auto-default',
      });
      emitHarnessEvent('question.answered', requestId, sessionId, { question, answer });
      return;
    }
    respondTool(
      requestId,
      toolRequestId,
      false,
      undefined,
      `question skipped: headless run has no answer for this question (policy=${policy.mode})`
    );
    emitHarnessEvent('question.skipped', requestId, sessionId, { question });
  }

  function handleTodo(
    message: Extract<AgentWorkerToMainMessage, { type: 'tool-request' }>
  ): void {
    const { requestId, toolRequestId, arguments: args } = message;
    const sessionId = sessionIdForRequest(requestId);
    const mirror = getSession(sessionId);
    const result = applyTodoToolRequest(mirror.todo, args, {
      creationOpen: mirror.creationOpen,
      defaultGoal: mirror.todo?.goal ?? '',
    });
    if (result.rejected) {
      // 状态零变化：只把当前快照 + 拒绝说明回传给模型。
      respondTool(requestId, toolRequestId, true, {
        todoList: result.ctx,
        digest: renderTodoListDigest(result.ctx),
        notice: TODO_CREATE_REJECTED_NOTICE,
      });
      return;
    }
    if (result.created) {
      mirror.creationOpen = false;
    }
    mirror.todo = result.ctx;
    const digest = renderTodoListDigest(result.ctx);
    respondTool(requestId, toolRequestId, true, { todoList: result.ctx, digest });
    emitHarnessEvent('todo.updated', requestId, sessionId, { digest });
  }

  /** 返回 null = 透传；返回 [] = 已本地应答并吞掉。 */
  function routeOutgoingToolRequest(
    message: Extract<AgentWorkerToMainMessage, { type: 'tool-request' }>
  ): AgentWorkerToMainMessage[] | null {
    if (!assembled) return null;
    const { toolName, arguments: args, requestId, toolRequestId } = message;
    if (toolName === 'question') {
      handleQuestion(message);
      return [];
    }
    if (toolName === 'todo') {
      handleTodo(message);
      return [];
    }
    // ask 执行期二次校验：镜像桌面 FilteringToolRegistry.execute（如 git 仅
    // 允许 GIT_READ_ONLY_ACTIONS）。定义层已剔除变更工具，这里兜住幻觉调用。
    if (isReadOnlyMode(assembled.mode)) {
      const def: IToolDefinition = assembled.toolDefinitions.find((tool) => tool.name === toolName)
        ?? { name: toolName, description: '', parameters: { type: 'object', properties: {} } };
      if (!allowToolForReadOnlyMode(def, args)) {
        respondTool(requestId, toolRequestId, false, undefined, readOnlyModeBlockMessage(def, args));
        emitHarnessEvent('tool.blocked', requestId, sessionIdForRequest(requestId), {
          toolName,
          reason: 'readOnlyMode',
        });
        return [];
      }
    }
    if (FILE_WRITE_TOOLS.has(toolName) && (targetsMemoryFile(args)
      || (Array.isArray(args.patches) && args.patches.some(targetsMemoryFile)))) {
      respondTool(requestId, toolRequestId, false, undefined, MEMORY_WRITE_INTERCEPT_NOTE);
      emitHarnessEvent('tool.blocked', requestId, sessionIdForRequest(requestId), {
        toolName, reason: 'memoryFile',
      });
      return [];
    }
    const projectDiagnostics = toolName === 'diagnostics' && args.project === true;
    if (projectDiagnostics || isUnavailableTool(toolName)) {
      respondTool(
        requestId,
        toolRequestId,
        false,
        undefined,
        projectDiagnostics
          ? 'uiBoundUnsupported: diagnostics(project:true) 仅桌面可用。请传 relativePath 查询单文件 LSP 诊断。'
          : `uiBoundUnsupported: ${toolName} 不在 headless harness 能力面内（CLI 契约 §5）`
      );
      emitHarnessEvent('tool.unsupported', requestId, sessionIdForRequest(requestId), { toolName });
      return [];
    }
    return null; // Rust-hosted：透传给 server
  }

  function updateHistoryOnResult(
    message: Extract<AgentWorkerToMainMessage, { type: 'result' }>,
    turn: ActiveRun,
    mode: AssembledHarness['mode'],
  ): typeof message {
    const mirror = getSession(turn.sessionId);
    const scopes = new Map(mirror.messages.map((item) => [item.id, item.projectMemoryScope]));
    if ((mode !== 'ask' || turn.projectMemoryScope === 'roleplay') && !scopes.has(turn.userMessageId)) {
      scopes.set(turn.userMessageId, turn.projectMemoryScope);
    }
    const keepScope = (item: IMessage): HistoryMessage => {
      const projectMemoryScope = scopes.get(item.id);
      return projectMemoryScope ? { ...item, projectMemoryScope } : item;
    };
    const deltaMessages = message.deltaMessages.map(keepScope);
    const fullMessages = message.fullMessages?.map(keepScope);
    if (turn.captureTranscript) {
      if (!message.archiveMessages?.length) return { ...message, deltaMessages };
      const archiveMessages = message.archiveMessages.filter((item) => item.id !== SESSION_BOOTSTRAP_MESSAGE_ID).map(keepScope);
      mirror.messages = [...mirror.messages, ...archiveMessages];
      if (message.compacted && fullMessages) {
        mirror.contextMessageIds = projectedArchiveIds(fullMessages, mirror.messages);
      } else if (mirror.contextMessageIds !== undefined) {
        const newIds = projectedArchiveIds(deltaMessages, mirror.messages);
        mirror.contextMessageIds = [...new Set([...mirror.contextMessageIds, ...newIds])];
      }
      return {
        // The named-session archive keeps the original image. Avoid serializing it
        // again in the model views once it has been consumed by an assistant turn.
        ...message, archiveMessages, deltaMessages: clearConsumedImageData(deltaMessages),
        ...(fullMessages ? { fullMessages: clearConsumedImageData(fullMessages) } : {}),
        ...(mirror.contextMessageIds !== undefined ? { contextMessageIds: mirror.contextMessageIds } : {}),
      };
    }
    if (message.compacted && fullMessages) {
      if (turn.projectMemoryScope === 'roleplay' && !fullMessages.some((item) => item.id === turn.userMessageId)) {
        const user: HistoryMessage = {
          id: turn.userMessageId,
          role: 'user',
          content: turn.prompt,
          timestamp: turn.startedAt,
          projectMemoryScope: 'roleplay',
        };
        let checkpointIndex = fullMessages.length - 1;
        while (checkpointIndex >= 0 && !fullMessages[checkpointIndex]?.metadata?.contextCheckpoint) checkpointIndex -= 1;
        if (checkpointIndex === -1) {
          fullMessages.push(user);
        } else {
          // SQLite preserves `synthetic` in its transcript extras so the
          // checkpoint cannot become the latest real user on a later CLI run.
          const checkpoint = fullMessages[checkpointIndex]!;
          fullMessages.splice(checkpointIndex, 1, user, { ...checkpoint, synthetic: true });
        }
      }
      mirror.messages = fullMessages.filter(
        (item) => item.id !== SESSION_BOOTSTRAP_MESSAGE_ID
      );
    } else {
      mirror.messages = [
        ...mirror.messages,
        ...deltaMessages.filter((item) => item.id !== SESSION_BOOTSTRAP_MESSAGE_ID),
      ];
    }
    return { ...message, deltaMessages, ...(fullMessages ? { fullMessages } : {}) };
  }

  function getFoldedMemorySource(mirror: SessionMirror, sourceIds: readonly string[], turn: ActiveRun): GateMessage[] {
    const foldedIds = new Set(sourceIds);
    const messages: GateMessage[] = [];
    let includesUser = false;
    for (const message of mirror.messages) {
      if (isToolImageMessage(message)) continue;
      if (message.role === 'user') includesUser = foldedIds.has(message.id);
      if (!includesUser || !foldedIds.has(message.id)) continue;
      if (message.role === 'user' || message.role === 'assistant') {
        messages.push({
          ...message, role: message.role,
          contextCheckpoint: message.contextCheckpoint ?? message.metadata?.contextCheckpoint,
        });
      }
    }
    if (foldedIds.has(turn.userMessageId) && !mirror.messages.some((message) => message.id === turn.userMessageId)) {
      // The live CLI prompt has not entered the mirror yet. Its ID is supplied
      // to the Worker when starting this run and must occur in the folded set.
      messages.push({ id: turn.userMessageId, role: 'user', content: turn.prompt, projectMemoryScope: 'project' });
    }
    return messages;
  }

  return {
    handleInbound(message) {
      if (message.type === 'harness/ping') {
        deps.emit({ type: 'harness-pong', protocolVersion: HARNESS_PROTOCOL_VERSION });
        return true;
      }
      if (message.type === 'harness/init') {
        try {
          handleInit(message.payload);
        } catch (error) {
          deps.emit({
            type: 'error',
            requestId: message.payload.requestId,
            error: `harness/init failed: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
        return true;
      }
      if (message.type === 'harness/run') {
        const { payload } = message;
        try {
          handleRun(payload);
        } catch (error) {
          requestSessions.delete(payload.requestId);
          deps.emit({
            type: 'error',
            requestId: payload.requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return true;
      }
      if (message.type === 'harness/memory-response') {
        memory.respond(message);
        return true;
      }
      if (message.type === 'cancel-session') memory.cancel(message.requestId);
      return false;
    },

    handleOutgoing(message) {
      if (!assembled) return [message];
      // Agent 在 IPC 前拒绝未声明工具，也应保留 CLI 的 tool.unsupported 事件。
      // 已分派的失败有 durationMs，跳过的调用有 arguments，无需再次报告。
      if (message.type === 'stream' && message.event.type === 'tool-call-end') {
        const { toolName, success, durationMs, arguments: args } = message.event;
        if (!success && durationMs === undefined && args === undefined && isUnavailableTool(toolName)) {
          emitHarnessEvent('tool.unsupported', message.requestId, sessionIdForRequest(message.requestId), { toolName });
        }
      }
      if (message.type === 'tool-request') {
        const routed = routeOutgoingToolRequest(message);
        return routed ?? [message];
      }
      if (message.type === 'result') {
        const { requestId } = message;
        const harness = assembled;
        const turn = requestSessions.get(requestId);
        const result = turn ? updateHistoryOnResult(message, turn, harness.mode) : message;
        if (harness.maintainMemory && turn?.projectMemoryScope === 'project') {
          // Emit the primary result before starting best-effort memory work.
          void Promise.resolve().then(async () => {
            const mirror = getSession(turn.sessionId);
            const outcome = await memory.run({
              requestId,
              workspacePath: harness.workspacePath,
              settings: harness.settings,
              ...getHeadlessTurnMemory(turn.prompt, message.response, result.archiveMessages ?? message.deltaMessages),
              refresh: (content) => remember(harness, mirror, content),
            });
            deps.emit({ type: 'harness-memory-finished', requestId, outcome });
          }).catch(() => {
            deps.emit({ type: 'harness-memory-finished', requestId, outcome: 'failed' });
          }).finally(() => requestSessions.delete(requestId));
        } else {
          requestSessions.delete(requestId);
          if (harness.maintainMemory && turn?.projectMemoryScope === 'roleplay') {
            // The CLI starts waiting for this frame after receiving the result.
            queueMicrotask(() => deps.emit({ type: 'harness-memory-finished', requestId, outcome: 'skipped' }));
          }
        }
        return [result];
      }
      if (message.type === 'error' || message.type === 'cancelled') {
        memory.cancel(message.requestId);
        requestSessions.delete(message.requestId);
        return [message];
      }
      if (message.type === 'refresh-bootstrap-request') {
        const turn = requestSessions.get(message.requestId);
        deps.deliverToLoop({
          type: 'refresh-bootstrap-response',
          bootstrapRequestId: message.bootstrapRequestId,
          success: true,
          bootstrap: assembled.maintainMemory && turn?.projectMemoryScope === 'project'
            ? buildBootstrap(assembled, getSession(turn.sessionId).memorySection) : null,
        });
        return [];
      }
      if (message.type === 'commit-context-compaction') {
        const sessionId = message.request.intent.sessionId || sessionIdForRequest(message.chatRequestId);
        const mirror = getSession(sessionId);
        const acknowledge = () => {
          mirror.compactionGeneration += 1;
          deps.deliverToLoop({
            type: 'commit-context-compaction-response',
            requestId: message.request.requestId,
            success: true,
            generation: mirror.compactionGeneration,
            compactionId: `harness-compaction-${mirror.compactionGeneration}`,
          });
        };
        const harness = assembled;
        const turn = requestSessions.get(message.chatRequestId);
        if (harness.maintainMemory && turn?.sessionId === sessionId && turn.projectMemoryScope === 'project') {
          void memory.run({
            requestId: message.chatRequestId,
            workspacePath: harness.workspacePath,
            settings: harness.settings,
            material: buildProjectMemoryCompactionMaterial(getFoldedMemorySource(mirror, message.request.commit.sourceMessageIds, turn)),
            refresh: (content) => remember(harness, mirror, content),
          }).then(acknowledge, acknowledge);
        } else {
          acknowledge();
        }
        return [];
      }
      return [message];
    },
  };
}
