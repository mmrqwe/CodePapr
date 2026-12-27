import type { AgentRuntimeHandle } from '../../agent/WorkerBackedAgent';
import type { TaskModelRoute } from '../../utils/modelRouting';
import { createAgent, createMainThreadAgent, type AgentRuntimeConfig } from './agentFactory';
import type { Settings, StoreGet, StoreSet, UIMessage } from './types';

export const EMPTY_AGENT = { _agent: null, _agentModel: null, _agentPromptKey: null, _agentSessionId: null };

interface SessionAgentOptions {
  settings: Settings;
  sessionId: string;
  workspacePath: string;
  messages: UIMessage[];
  route: TaskModelRoute;
  runtimeSystemPrompt: string;
  runtimeAgentConfig: AgentRuntimeConfig;
}

/** A session can outlive many handles. Only its installed handle may commit a summary. */
export function buildSessionAgent(get: StoreGet, options: SessionAgentOptions, useMainThread = false) {
  const { settings, sessionId, workspacePath, messages, route, runtimeSystemPrompt, runtimeAgentConfig } = options;
  const factory = useMainThread ? createMainThreadAgent : createAgent;
  const commit = runtimeAgentConfig.onMidLoopCompactionCommit;
  const handle: AgentRuntimeHandle = factory(settings, sessionId, workspacePath, messages, {
    model: route.model,
    thinkingEnabled: route.thinkingEnabled,
    temperature: route.temperature,
    maxTokens: route.maxTokens,
    systemPrompt: runtimeSystemPrompt,
  }, !commit ? runtimeAgentConfig : {
    ...runtimeAgentConfig,
    onMidLoopCompactionCommit: async (proposal) => {
      if (get()._agent !== handle) throw new DOMException('Retired runtime', 'AbortError');
      await commit(proposal);
    },
  });
  return handle;
}

export function retireAgent(agent: AgentRuntimeHandle): void {
  try {
    // app-agent（papr.agent.run）不占 isLoading，等它结算完再销毁。
    if (agent.hasActiveAppAgentRequests?.()) agent.detachAndCleanupWhenIdle?.();
    else agent.destroy();
  } catch {
    // already torn down
  }
}

/** 失效并回收当前 agent（app-agent 在飞时改为结算后自毁，不连带杀掉）。
 *  同步置空 _agent 等字段：取消/出错的回合不会进入 agent 的 logStore
 *  （worker 取消/出错不提交 delta），复用旧实例会让下一条消息的上下文
 *  缺少被取消/失败的回合——UI 显示但模型看不到（N3 失忆）。置空后下一条
 *  消息按 sessionMessages 全量重建，上下文与 UI 一致。 */
export function invalidateAgentHandle(get: StoreGet, set: StoreSet): void {
  const stale = get()._agent;
  if (!stale) return;
  set(EMPTY_AGENT);
  retireAgent(stale);
}

/** Cancel only the chat session. Independent app agents retire when they finish. */
export function cancelSessionAndInvalidate(get: StoreGet, set: StoreSet) {
  const agent = get()._agent;
  if (!agent) return;
  try {
    agent.cancelSession();
  } catch {
    // A broken channel can fail synchronously. Still release its UI state.
  }
  if (get()._agent === agent) invalidateAgentHandle(get, set);
}
