import {
  ToolRegistry, FilteringToolRegistry, allowToolForReadOnlyMode, readOnlyModeBlockMessage,
  isReadOnlyMode, applyMinimalToolProfile, Serializer, type PromptMode,
} from '@codepapr/core';
import type { IChatStreamEvent } from '@codepapr/types';
import { registerWorkspaceTools } from '../tools/workspaceTools';
import { toolByName } from '../tools/workspaceToolDefinitions';
import { bindWorkspaceFileTurn } from '../tools/workspaceFileVersions';
import { registerMediaTool } from '../tools/mediaTools';
import { registerMcpTools } from '../tools/mcpTools';
import { registerTodoListTools } from '../tools/todoListTool';
import { mcpSearchHidesNativeWeb } from '../utils/mcpTypes';
import { resolveWorkerMultimodalEnabled } from '../store/internals/providerFactory';
import type { AgentWorkerToMainMessage, AgentWorkerToolResponse, WorkerAgentRuntimeConfig } from './agentWorkerProtocol';
import type { ToolProgressStreamEvent, WorkerBackedAgentConfig } from './WorkerBackedAgent';

type ToolRequest = Extract<AgentWorkerToMainMessage, { type: 'tool-request' }>;
type ToolStart = Extract<IChatStreamEvent, { type: 'tool-call-start' }>;

export interface ToolExecutionContext {
  modelTier?: WorkerAgentRuntimeConfig['chatTier'];
  toolCallId?: string;
  onProgress?: (event: ToolProgressStreamEvent) => void;
  /** 取消通道：cancel-tool-request / 会话取消 / agent 销毁时 abort。bash 等
   *  长耗时工具必须监听并停止执行，否则取消后仍在后台跑完。 */
  signal?: AbortSignal;
  /** app agent 专属：该 app 的两轴访问档（bash 沙箱构建用） */
  appAccess?: { network: boolean; workspaceWrite: boolean; allowCodepaprApps?: boolean };
  /** PR5（ADR-009 第11条）：本回合 canonical user message id（recall anchor）。 */
  userMessageId?: string;
}

/** Current frames already carry a call ID. Keep a reference for older senders
 * and compare argument values only if the ID is absent. */
export class PendingToolCalls {
  private readonly calls = new Map<string, ToolStart>();

  get size() { return this.calls.size; }

  observe(event: IChatStreamEvent) {
    if (event.type === 'tool-call-start') {
      if (!this.calls.has(event.toolCallId)) this.calls.set(event.toolCallId, event);
    } else if (event.type === 'tool-call-end') {
      if (event.toolCallId) this.calls.delete(event.toolCallId);
      else {
        for (const [id, call] of this.calls) {
          if (call.toolName !== event.toolName) continue;
          this.calls.delete(id);
          break;
        }
      }
    }
  }

  match(request: ToolRequest) {
    if (request.toolCallId) return request.toolCallId;
    let key: string | undefined;
    for (const call of this.calls.values()) {
      if (call.toolName !== request.toolName) continue;
      key ??= Serializer.stringify(request.arguments);
      if (Serializer.stringify(call.arguments) === key) return call.toolCallId;
    }
    return undefined;
  }
}

function createRegistry(config: WorkerBackedAgentConfig) {
  const mode: PromptMode = config.runtime.mode ?? 'agent';
  const registry = isReadOnlyMode(mode)
    ? new FilteringToolRegistry(allowToolForReadOnlyMode, readOnlyModeBlockMessage)
    : new ToolRegistry();
  registerWorkspaceTools(
    registry,
    config.workspacePath,
    config.runtime.editHistory,
    config.runtime.onWorkspaceMutated,
    {
      disableWebSearchTools: mcpSearchHidesNativeWeb(config.settings.mcp, config.settings.agentToolProfile),
      graphOutputChars: Math.min(config.settings.toolOutputInterceptChars, config.settings.toolOutputCeilingChars),
      multimodalEnabled: config.exposeReadImage ?? resolveWorkerMultimodalEnabled(config.settings, config.model),
      mode,
      sessionId: config.sessionId,
    },
  );

  registerMediaTool(registry, config.workspacePath, mode, config.mediaProvider);

  // TodoList 工具：handler 改主线程的 store，由 Worker 通过 tool-request 桥回执行
  // 极简工具面：todo/MCP 不在 allowlist，不注册（worker 收到的
  // toolDefinitions 同步缺位，幻觉调用在 worker 侧报 unknown tool）。
  const minimalSurface = config.settings.agentToolProfile === 'minimal';
  if (!minimalSurface) {
    registerTodoListTools(registry, config.sessionId);

    registerMcpTools(registry, config.settings.mcp, config.runtime.mcpToolDefinitions ?? [], config.runtime.mcpToolMappings, config.workspacePath);
  }

  // mode 过滤（hideFromLlm / FilteringToolRegistry）之上叠加 profile → mode ∩ profile。
  applyMinimalToolProfile(registry, config.settings.agentToolProfile);

  // Send only the LLM-visible tools to the worker. getAll() would also include
  // hideFromLlm/softHideFromLlm tools (e.g. read_image when multimodal is off,
  // graph, deprecated aliases); the worker re-registers everything it receives
  // as normal tools, so any hidden tool sent over would leak back into the main
  // agent's getLlmTools() prefix. Subagents still reach graph via the worker's
  // re-registration + getAll()/whitelist selection.
  return registry;
}

interface Execution {
  requestId: string;
  controller: AbortController;
}

/** Own the UI tool lifetime, including progress, transforms, and late replies.
 * Rust-hosted tools emit activity only and share the same idle accounting. */
export class WorkerToolBridge {
  private readonly active = new Map<string, Execution>();
  private readonly registry: ToolRegistry;

  constructor(
    private readonly config: WorkerBackedAgentConfig,
    private readonly reply: (response: AgentWorkerToolResponse) => void,
    private readonly activity: (requestId: string) => void,
  ) {
    this.registry = createRegistry(config);
  }

  get definitions() { return [...this.registry.getLlmTools()]; }
  get busy() { return this.active.size > 0; }

  /** These two manifest names have handlers but are hidden in chat. Recover
   * only explicit declarations, before intersecting them with App grants. */
  appAliases(requested?: string[]) {
    if (this.config.runtime.mode !== 'app' || this.config.settings.agentToolProfile === 'minimal') return [];
    return ['local_time_now', 'skill_load']
      .filter(name => requested?.includes(name) && !this.registry.has(name) && this.registry.hasHandler(name))
      .map(toolByName);
  }

  belongsTo(toolId: string, requestId: string) {
    return this.active.get(toolId)?.requestId === requestId;
  }

  hostActivity(message: Extract<AgentWorkerToMainMessage, { type: 'tool-host-activity' }>) {
    const { requestId, toolRequestId, phase } = message;
    if (phase === 'start') {
      if (this.active.has(toolRequestId)) return;
      this.active.set(toolRequestId, { requestId, controller: new AbortController() });
    } else {
      if (!this.belongsTo(toolRequestId, requestId)) return;
      this.active.delete(toolRequestId);
    }
    this.activity(requestId);
  }

  cancel(requestId: string, toolId: string) {
    const execution = this.active.get(toolId);
    if (execution?.requestId !== requestId) return;
    this.active.delete(toolId);
    execution.controller.abort();
  }

  abort(requestId?: string) {
    for (const [toolId, execution] of this.active) {
      if (requestId === undefined || execution.requestId === requestId) this.cancel(execution.requestId, toolId);
    }
  }

  async run(message: ToolRequest, owner: object, toolCallId?: string, progress?: ToolExecutionContext['onProgress']) {
    const { requestId, toolRequestId } = message;
    if (this.active.has(toolRequestId)) return;
    const controller = new AbortController();
    const execution = { requestId, controller };
    this.active.set(toolRequestId, execution);
    const current = () => this.active.get(toolRequestId) === execution;
    const context: ToolExecutionContext = {
      modelTier: message.modelTier,
      toolCallId,
      appAccess: message.appAccess,
      signal: controller.signal,
      userMessageId: message.userMessageId,
      onProgress: progress ? event => { if (current()) progress(event); } : undefined,
    };

    let response: AgentWorkerToolResponse;
    try {
      this.activity(requestId);
      bindWorkspaceFileTurn(controller.signal, owner);
      let result = await this.registry.execute(message.toolName, message.arguments, { ...context });
      if (!current()) return;
      if (this.config.transformToolResult) result = await this.config.transformToolResult(result, context);
      response = { requestId, toolRequestId, success: true, result };
    } catch (error) {
      response = { requestId, toolRequestId, success: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!current()) return;
    this.active.delete(toolRequestId);
    this.activity(requestId);
    this.reply(response);
  }
}
