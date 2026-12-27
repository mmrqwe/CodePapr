import { AppendOnlyLog, type EditHistory } from '@codepapr/core';
import type { IAgentResponse, IChatRequest, IChatStreamEvent, IImageContent, IMessage, IToolDefinition } from '@codepapr/types';
import { OpenAIProvider, ClaudeProvider, ProviderRequestError, getGlobalFetchFn } from '@codepapr/api';
import { createId } from '../utils/createId';
import type { MeteredChatEvent } from '../utils/agentUsage';
import {
  isPermissionWaitActive,
  subscribePermissionWait,
} from '../store/permissionStore';
import type { WorkspaceMutationListener } from '../tools/workspaceTools';
import type { MediaProvider } from '@codepapr/api';
import { getTodoListContext } from '../tools/todoListRegistry';
import {
  createAppAgentIdleWindow,
  type AgentWorkerChatPayload,
  type AgentWorkerToMainMessage,
  type MainToAgentWorkerMessage,
  type MidLoopCompactionCommit,
  type WorkerAgentParameters,
  type WorkerAgentRuntimeConfig,
  type WorkerAgentSettings,
  type AppAgentPayload,
  type AppAgentResult,
} from './agentWorkerProtocol';
import {
  startSubagentProgress,
  pushSubagentStep,
  completeSubagentProgress,
  finalizeSubagentRunsForRequest,
} from '../utils/subagentProgress';
import type { AgentRuntimeTransport } from './agentRuntimeHost';
import { WorkerTransport } from './workerTransport';
import { createAgentStreamBuffer } from './agentStreamBuffer';
import { appRequestContext } from './appAgentContext';

import { PendingToolCalls, WorkerToolBridge, type ToolExecutionContext } from './workerToolBridge';

export interface ToolProgressStreamEvent {
  type: 'tool-call-progress';
  toolCallId?: string;
  toolName: string;
  arguments: Record<string, unknown>;
  statusText?: string;
  output?: string;
}

export type AgentRuntimeStreamEvent = MeteredChatEvent | ToolProgressStreamEvent;

interface PendingWorkerRequest {
  pendingToolCalls: PendingToolCalls;
  resolve: (value: IAgentResponse) => void;
  reject: (error: Error) => void;
  stream?: ReturnType<typeof createAgentStreamBuffer>;
}

const STREAM_DELTA_FLUSH_INTERVAL_MS = 240;
const STREAM_SNAPSHOT_INTERVAL_MS = 2000;
// Heartbeat: while requests are in flight, ping the worker periodically. A
// silently dead worker (e.g. killed by WebKit on display sleep) never fires
// an 'error' event and would otherwise leave the chat promise hanging until
// the much slower store-level idle watchdog. Missing pongs for longer than
// the timeout declares the worker crashed, triggering recovery.
const WORKER_HEARTBEAT_INTERVAL_MS = 5000;
const WORKER_HEARTBEAT_TIMEOUT_MS = 15000;
// Worker-only: a never-answered pong gets a longer grace window. The first
// turn pays the full-sync cost, and WebKit still throttles after a page thaw.
// Sidecar is a real Node process and uses the normal 15s timeout.
const WORKER_HEARTBEAT_INITIAL_GRACE_MS = 60000;
const MAX_WORKER_DIAGNOSTICS = 20;
// 取消 ACK 宽限：用户点停止后，worker 必须在该窗口内回 canceller ACK，
// 否则被硬 terminate。固定 2s 会误杀"慢但健康"的 worker——大上下文同步
// （全量日志 clone + getByteLength 逐条哈希）会阻塞 worker 事件循环数秒，
// cancel-session 处理与 ACK 都排在其后。10s 覆盖同步开销；
// 只有被取消请求自身的进度才能延长等待，最长 30 秒。
const CANCEL_ACK_GRACE_MS = 10_000;
const MAX_CANCEL_WAIT_MS = 30_000;

/** Error thrown when the agent worker crashes (OOM, uncaught exception, etc.).
 *  The `chat()` promise rejects with this so the store's catch block can
 *  reset `isLoading` and offer recovery. */
export class WorkerCrashError extends Error {
  readonly isWorkerCrash = true;
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = 'WorkerCrashError';
  }
}

/** Error thrown when the agent was deliberately destroyed mid-turn (session
 *  switch / new session / settings change). 与 WorkerCrashError 严格区分：
 *  崩溃恢复链（runWithCrashRecovery）只对真实崩溃重建并重跑回合——销毁意味着
 *  用户主动中断，绝不能再执行一遍回合（bash/git commit 等非幂等副作用会
 *  重复执行且用户不可见）。上层应把它当作取消处理。 */
export class AgentDestroyedError extends Error {
  readonly isAgentDestroyed = true;
  constructor(message: string, readonly detail?: string) {
    super(message);
    this.name = 'AgentDestroyedError';
  }
}

export interface AgentRuntimeHandle {
  readonly chatTier?: WorkerAgentRuntimeConfig['chatTier'];
  chat(
    userInput: string,
    onStreamEvent?: (event: AgentRuntimeStreamEvent) => void,
    images?: IImageContent[],
    /** PR1：主线程生成的 canonical user 消息 ID（ADR-009 前置）。 */
    userMessageId?: string
  ): Promise<IAgentResponse>;
  getSession(): { logStore: AppendOnlyLog };
  cancel(): void;
  /** 仅取消当前聊天回合（会话），不影响在飞的 papr app-agent 执行。
   *  停止按钮走此路径；destroy() 仍走 cancel()（连带 app-agent）。 */
  cancelSession(): void;
  destroy(): void;
  /** Returns true if the worker has crashed and can no longer process messages. */
  isCrashed(): boolean;
  runAppAgent(
    payload: AppAgentPayload,
    onStream?: (event: IChatStreamEvent) => void,
    requestId?: string,
  ): Promise<AppAgentResult>;
  cancelAppAgent(requestId: string): void;
  /** 是否仍有在飞的 app-agent（papr.agent.run）请求。 */
  hasActiveAppAgentRequests?(): boolean;
  /** 标记已被替换：在飞的 app-agent 请求全部结算后再销毁，避免杀掉运行中的执行。 */
  detachAndCleanupWhenIdle?(): void;
  /** 是否仍有主线程在飞的工具执行（含静默长工具）。空闲看门狗据此
   *  暂停：工具自身的 IPC 超时负责兜底，不能被 5.5 分钟的看门狗误杀（N6）。 */
  hasInflightToolExecutions?(): boolean;
  /** 是否仍有在飞的 chat 请求（模型回合，含 mid-loop 压缩）。空闲看门狗据此
   *  暂停：模型静默由 worker 层 chatIdle / streamIdle / 重连负责，不能被
   *  5.5 分钟的看门狗误杀（N6）。 */
  hasInflightChatRequests?(): boolean;
  /** Sidecar 不在 WKWebView 里跑：隐藏页面 / 解冻宽限对它无效。 */
  isolatedFromWebKit?(): boolean;
}

export interface WorkerBackedAgentConfig {
  sessionId: string;
  workspacePath: string;
  initialMessages: IMessage[];
  settings: WorkerAgentSettings;
  /** Executed by the UI tool bridge without sending the media credential to the Worker. */
  mediaProvider?: MediaProvider | null;
  providerName: WorkerAgentSettings['provider'];
  model: string;
  systemPrompt: string;
  parameters: WorkerAgentParameters;
  runtime: WorkerAgentRuntimeConfig & {
    editHistory?: EditHistory;
    onWorkspaceMutated?: WorkspaceMutationListener;
  };
  /** Called periodically during streaming so the store can persist a
    *  debounced snapshot of in-flight content for crash recovery. */
  onStreamSnapshot?: () => void;
  /** Re-reads volatile disk state (memory.md) and rebuilds the session
   *  bootstrap. Invoked when the worker's mid-loop compaction resets the epoch
   *  so memory stays fresh across long sessions. Returns null/empty to skip. */
  onRefreshBootstrap?: () => Promise<string | null>;
  /** Whether `read_image` is visible to this agent (native vision or fast offload). */
  exposeReadImage?: boolean;
  /** Convert `__images` tool results when the running model cannot see them. */
  transformToolResult?: (result: unknown, context: ToolExecutionContext) => Promise<unknown>;
  /** PR1（ADR-005）：worker 产出 mid-loop 压缩提交数据后，由主线程 Store
   *  校验并单事务持久化 surface/compaction 记录。 */
  onMidLoopCompactionCommit?: (commit: MidLoopCompactionCommit) => Promise<void> | void;
  /** Defaults to a Web Worker. Desktop P0 uses a Node sidecar transport. */
  transport?: AgentRuntimeTransport;
}

/** A failed UI consumer must not prevent a completed turn from settling. */
function protectStreamListener<T>(listener?: (event: T) => void) {
  if (!listener) return undefined;
  let warned = false;
  return (event: T) => {
    try {
      listener(event);
    } catch {
      if (!warned) console.warn('[AgentWorker] Stream listener failed');
      warned = true;
    }
  };
}

function reconstructWorkerError(message: Extract<AgentWorkerToMainMessage, { type: 'error' }>): Error {
  if (message.errorName === 'ProviderRequestError' && message.errorDetails) {
    return new ProviderRequestError({
      ...message.errorDetails,
      provider: message.errorDetails.provider ?? 'unknown',
      message: message.error,
    });
  }
  const error = new Error(message.error);
  if (message.errorName) {
    error.name = message.errorName;
  }
  return error;
}

let activeInstance: WorkerBackedAgent | null = null;

export function getActiveAgent(): WorkerBackedAgent | null {
  return activeInstance;
}

function toWorkerRuntimePayload(
  runtime: WorkerBackedAgentConfig['runtime']
): WorkerAgentRuntimeConfig {
  return {
    chatTier: runtime.chatTier,
    rulesSection: runtime.rulesSection,
    customPrompt: runtime.customPrompt,
    memorySection: runtime.memorySection,
    lang: runtime.lang,
    mode: runtime.mode,
    skillDefinitions: runtime.skillDefinitions,
    agentDefinitions: runtime.agentDefinitions,
  };
}

export class WorkerBackedAgent implements AgentRuntimeHandle {
  get chatTier() { return this.config.runtime.chatTier; }

  private readonly transport: AgentRuntimeTransport;
  private readonly logStore: AppendOnlyLog;
  private readonly toolDefinitions: IToolDefinition[];
  private readonly tools: WorkerToolBridge;
  private readonly pendingRequests = new Map<string, PendingWorkerRequest>();
  private readonly appAgentRequests = new Map<string, {
    resolve: (result: AppAgentResult) => void;
    reject: (error: Error) => void;
    idleWindow: ReturnType<typeof createAppAgentIdleWindow>;
    timeoutTimer: ReturnType<typeof setTimeout> | null;
    stream?: ReturnType<typeof createAgentStreamBuffer>;
  }>();
  private readonly pendingFetchControllers = new Map<string, AbortController>();
  private unsubscribePermissionWait: (() => void) | null = null;
  private permissionWaitActive = false;
  private activeRequestId: string | null = null;
  private cancelTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelRequestId: string | null = null;
  /** 取消请求发起时刻：重武装宽限窗的硬上限基准（见 handleWorkerMessage）。 */
  private cancelRequestedAt: number | null = null;
  private crashed = false;
  /** Original crash cause, kept so errors thrown after the crash (chat() on a
   *  dead agent) can report why the worker died instead of a generic message. */
  private crashInfo: { message: string; detail?: string } | null = null;
  private heartbeatTimerId: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  /** Last time a ping was actually posted / the heartbeat tick ran. Distinguishes
   *  "worker didn't answer a delivered ping" from "the timer itself was delayed
   *  by page suspension" (see startHeartbeat). */
  private lastPingAt = 0;
  private lastTickAt = 0;
  /** False until the first pong arrives; switches the heartbeat from the
   *  initial grace window to the normal timeout. */
  private hasReceivedPong = false;
  /** Recent worker-side diagnostics (global errors, unhandled rejections,
   *  handler failures) included in the crash log for post-mortem analysis. */
  private readonly workerDiagnostics: string[] = [];
  private snapshotTimerId: ReturnType<typeof setTimeout> | null = null;
  // Tracks the log length the worker's per-session cache should currently hold.
  // 5.0.1：不同步时不再全量克隆——主线程日志只追加（delta 仅经 result 落地），
  // 因此缓存坐标落后/超前都可用「前缀级联哈希校验 + 裁剪/追赶」增量修复；
  // 校验失败由 worker 发 sync-mismatch 换全量。回合出错/取消时保留坐标（缓存
  // 可能残留部分回合尾部，长度对不上但前缀一致，下次增量校验后裁剪即可）。
  // Fresh per WorkerBackedAgent instance, so a recreated worker always starts
  // with a full sync.
  private readonly workerSyncedLength = new Map<string, number>();
  /** 已被 store 替换（detach）：在飞的 app-agent 请求全部结束后自我销毁。 */
  private detached = false;
  private destroyed = false;

  constructor(private readonly config: WorkerBackedAgentConfig) {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    activeInstance = this;
    this.logStore = new AppendOnlyLog(config.sessionId);
    if (config.initialMessages.length) this.logStore.replaceMessages(config.initialMessages);

    this.tools = new WorkerToolBridge(
      config,
      payload => this.postToWorker({ type: 'tool-response', payload }),
      requestId => this.armAppAgentIdleTimer(requestId),
    );
    this.toolDefinitions = this.tools.definitions;
    this.transport = config.transport ?? new WorkerTransport();
    this.unsubscribePermissionWait = subscribePermissionWait((waiting) => {
      this.permissionWaitActive = waiting;
      for (const requestId of this.appAgentRequests.keys()) {
        if (waiting) {
          const entry = this.appAgentRequests.get(requestId);
          if (entry?.timeoutTimer !== null && entry?.timeoutTimer !== undefined) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
          }
        } else {
          this.armAppAgentIdleTimer(requestId);
        }
      }
      this.postToWorker({ type: 'permission-wait', waiting } satisfies MainToAgentWorkerMessage);
    });
    this.transport.setRequestOwner?.(this.ownsRequest);
    this.transport.addMessageListener(this.handleRuntimeMessage);
    this.transport.addErrorListener((error) => {
      this.handleCrash(
        error.message.startsWith('Agent ') ? error.message : `Agent runtime crashed: ${error.message}`,
        error.detail,
      );
    });
    if (!this.isolatedFromWebKit() && typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    this.startHeartbeat();
    // Warm the runtime caches up front so app agents can run before any chat
    // turn (messages are processed in order, so this lands before any request).
    this.postToWorker({
      type: 'init',
      payload: {
        settings: config.settings,
        toolDefinitions: this.toolDefinitions,
        workspacePath: config.workspacePath,
        runtime: toWorkerRuntimePayload(config.runtime),
      },
    } satisfies MainToAgentWorkerMessage);
    if (isPermissionWaitActive()) {
      this.permissionWaitActive = true;
      this.postToWorker({ type: 'permission-wait', waiting: true } satisfies MainToAgentWorkerMessage);
    }
  }

  /** Detects a silently dead worker (no 'error' event, e.g. OS memory kill):
   *  while requests are pending, a ping must be answered within the timeout.
   *
   *  Suspension-safe: WKWebView freezes/throttles the page when the window is
   *  occluded or the display sleeps — interval callbacks can be delayed for
   *  minutes while the worker is perfectly healthy. A delayed tick therefore
   *  proves nothing: refresh the baseline and re-probe. Likewise, while the
   *  page is hidden the worker may be frozen with it and cannot answer; only a
   *  ping that was actually delivered and went unanswered past the timeout
   *  declares the worker dead. Sidecar runs in its own process: it keeps
   *  normal detection regardless of page visibility and throttling. */
  private startHeartbeat(): void {
    if (this.heartbeatTimerId !== null) return;
    this.lastPongAt = Date.now();
    this.lastTickAt = this.lastPongAt;
    this.heartbeatTimerId = setInterval(() => {
      if (this.crashed) return;
      const now = Date.now();
      const sinceLastTick = now - this.lastTickAt;
      this.lastTickAt = now;
      if (this.pendingRequests.size === 0 && this.appAgentRequests.size === 0) {
        // Idle: nothing to protect; keep the baseline fresh so a request that
        // starts right after doesn't trip on a stale timestamp.
        this.lastPongAt = now;
        return;
      }
      // Timer throttling / suspension: previous ticks did not run, so the age
      // of the last pong says nothing about the worker. Re-arm and probe again.
      if (sinceLastTick > WORKER_HEARTBEAT_INTERVAL_MS * 2) {
        this.lastPongAt = now;
        this.sendHeartbeatPing();
        return;
      }
      // Hidden page: the WKWebView worker is (or just was) frozen with it; an
      // unanswered ping is not evidence of death. handleVisibilityChange
      // refreshes the baseline on thaw and normal detection resumes.
      if (!this.isolatedFromWebKit() && this.isPageHidden()) {
        this.lastPongAt = now;
        this.sendHeartbeatPing();
        return;
      }
      const timeout = this.hasReceivedPong || this.isolatedFromWebKit()
        ? WORKER_HEARTBEAT_TIMEOUT_MS
        : WORKER_HEARTBEAT_INITIAL_GRACE_MS;
      // Only a delivered ping can prove death: require a ping sent after the
      // last pong before declaring a crash.
      if (this.lastPingAt > this.lastPongAt && now - this.lastPongAt > timeout) {
        this.handleCrash(
          `Agent worker unresponsive (no heartbeat for ${Math.round(timeout / 1000)}s)`,
          undefined,
          !this.permissionWaitActive,
        );
        return;
      }
      this.sendHeartbeatPing();
    }, WORKER_HEARTBEAT_INTERVAL_MS);
  }

  private sendHeartbeatPing(): void {
    try {
      this.lastPingAt = Date.now();
      this.postToWorker({ type: 'ping' } satisfies MainToAgentWorkerMessage);
    } catch {
      // posting to a dead runtime can throw in some engines — treat as crash
      this.handleCrash('Agent worker unresponsive (heartbeat post failed)');
    }
  }

  private isPageHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimerId !== null) {
      clearInterval(this.heartbeatTimerId);
      this.heartbeatTimerId = null;
    }
  }

  /** Page thaw (display back on / window visible again): timers were skewed
   *  while the page was frozen, so refresh the heartbeat baseline instead of
   *  declaring a healthy worker dead on stale arithmetic. A genuinely dead
   *  worker is still caught one timeout window later. */
  private readonly handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.lastPongAt = Date.now();
    }
  };

  isCrashed(): boolean {
    return this.crashed;
  }

  isolatedFromWebKit(): boolean {
    return this.transport.kind === 'sidecar';
  }

  /** postMessage 统一出口：crashed/destroyed 后 worker 已被 terminate，直接
   *  跳过投递（部分引擎向已终止 worker postMessage 会抛异常，异步回调里
   *  抛出还会变成 unhandledrejection）。所有无守卫的裸调用都必须走这里。 */
  private postToWorker(
    message: MainToAgentWorkerMessage,
    transfer?: Transferable[]
  ): void {
    if (this.crashed || this.destroyed) return;
    try {
      this.transport.post(message, transfer);
    } catch (error) {
      this.handleCrash('Failed to post to agent runtime', String(error));
    }
  }

  private crashCause(): string {
    if (!this.crashInfo) return 'unknown cause';
    return this.crashInfo.detail
      ? `${this.crashInfo.message} (${this.crashInfo.detail})`
      : this.crashInfo.message;
  }

  getSession(): { logStore: AppendOnlyLog } {
    return {
      logStore: this.logStore,
    };
  }

  /** 取消当前回合和本实例的 app-agent 请求。 */
  cancel(): void {
    this.cancelSession();
    this.cancelAllAppAgents();
  }

  /** 停止按钮只取消当前回合及其工具和权限请求。 */
  cancelSession(): void {
    if (this.destroyed || this.crashed) return;
    const requestId = this.activeRequestId;
    if (!requestId) return;

    const pending = this.pendingRequests.get(requestId);
    if (!pending) {
      this.activeRequestId = null;
      return;
    }

    this.cancelSessionCore(requestId, pending);
  }

  private cancelSessionCore(
    requestId: string,
    pending: PendingWorkerRequest,
  ): void {
    if (this.cancelRequestId === requestId) return;
    this.cancelRequestId = requestId;
    this.cancelRequestedAt = Date.now();
    this.clearSnapshotTimer();

    this.tools.abort(requestId);

    this.postToWorker({
      type: 'cancel-session',
      requestId,
    } satisfies MainToAgentWorkerMessage);

    if (this.crashed || !this.pendingRequests.has(requestId)) return;
    this.scheduleCancelTermination(requestId, pending, CANCEL_ACK_GRACE_MS);
  }

  private releaseChatRequest(requestId: string, pending: PendingWorkerRequest) {
    this.clearCancelTimer(requestId);
    this.pendingRequests.delete(requestId);
    if (this.activeRequestId === requestId) {
      this.clearSnapshotTimer();
      this.activeRequestId = null;
    }
    this.tools.abort(requestId);
    finalizeSubagentRunsForRequest(requestId);
    pending.stream?.finish();
  }

  private settleCancelled(requestId: string): void {
    const pending = this.pendingRequests.get(requestId);
    if (!pending) return;
    this.releaseChatRequest(requestId, pending);
    // Keep the log coordinate. The next sync checks its prefix and trims
    // any partial tail left by this turn in the worker cache.
    pending.reject(new DOMException('Session was cancelled', 'AbortError'));
  }

  /** 硬终止兜底：worker 未在宽限窗口内回 ACK（卡死/已死）时 terminate。 */
  private scheduleCancelTermination(
    requestId: string,
    pending: PendingWorkerRequest,
    graceMs: number
  ): void {
    this.cancelTimer = setTimeout(() => {
      if (this.pendingRequests.get(requestId) !== pending || this.cancelRequestId !== requestId) return;
      this.handleCrash('Agent worker did not acknowledge cancel (terminated)');
    }, graceMs);
  }

  hasActiveAppAgentRequests(): boolean {
    return this.appAgentRequests.size > 0;
  }

  /** 是否有在飞的 chat 请求（模型回合）。Store 空闲看门狗据此推迟：模型
   *  静默由 worker 层 chatIdle / streamIdle / 重连负责，看门狗不得把正常的
   *  长模型等待（大上下文 TTFB、keepalive 保活、mid-loop 压缩）误杀（N6）。 */
  hasInflightChatRequests(): boolean {
    return this.pendingRequests.size > 0 && !this.crashed;
  }

  hasInflightToolExecutions(): boolean {
    if (this.tools.busy) {
      return true;
    }
    // Agent 已发出 tool-call-start、但 tool-request 尚未跨桥（或仍在主线程
    // 消息队列排队，如睡眠解冻瞬间）的窗口同样算工具在飞：否则 store 空闲
    // 看门狗会在解冻竞态里把活着回合误判为静默并取消。条目随 tool-call-end
    // 移除，chat resolve/reject 时 pending 整体删除，不会无限期膨胀。
    for (const pending of this.pendingRequests.values()) {
      if (pending.pendingToolCalls.size > 0) {
        return true;
      }
    }
    return false;
  }

  /** 标记该 agent 已被 store 替换：仍有 app-agent（papr.agent.run）在飞时
   *  立即 destroy 会杀掉运行中的 app 执行，改为等全部结算后自我销毁。 */
  detachAndCleanupWhenIdle(): void {
    this.detached = true;
    this.maybeCleanupDetached();
  }

  private maybeCleanupDetached(): void {
    if (this.detached && !this.destroyed && this.appAgentRequests.size === 0) {
      this.destroy();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    // The sidecar survives a detach. Send cancellation before closing this
    // transport, using only requests owned by this agent.
    this.destroyed = true;
    try {
      for (const requestId of this.pendingRequests.keys()) {
        this.transport.post({ type: 'cancel-session', requestId });
      }
      for (const requestId of this.appAgentRequests.keys()) {
        this.transport.post({ type: 'cancel-app-agent', requestId });
      }
    } catch {
      // A closed transport cannot turn an intentional destroy into a retry.
    }
    this.clearCancelTimer();
    this.clearHeartbeat();
    this.clearSnapshotTimer();
    this.tools.abort();
    this.abortAllPendingFetches();
    this.unsubscribePermissionWait?.();
    this.unsubscribePermissionWait = null;
    this.rejectAllAppAgentRequests(new Error('Agent was destroyed'));
    // 销毁是用户主动中断，立即结束调用方等待，并阻止崩溃恢复自动重跑。
    const destroyError = new AgentDestroyedError('Agent was destroyed');
    for (const [requestId, pending] of this.pendingRequests) {
      this.releaseChatRequest(requestId, pending);
      pending.reject(destroyError);
    }
    this.activeRequestId = null;
    this.crashed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (activeInstance === this) {
      activeInstance = null;
    }
    try {
      this.transport.terminate();
    } catch {
      // worker may already be terminated
    }
  }

  async chat(
    userInput: string,
    onStreamEvent?: (event: AgentRuntimeStreamEvent) => void,
    images?: IImageContent[],
    userMessageId?: string
  ): Promise<IAgentResponse> {
    if (this.destroyed) {
      // 已被销毁的 agent 拒绝新回合：用 AgentDestroyedError（而非
      // WorkerCrashError），避免崩溃恢复链对已销毁的 agent 重建重跑。
      throw new AgentDestroyedError('Agent was destroyed');
    }
    if (this.crashed) {
      throw new WorkerCrashError(
        `Agent worker has crashed and cannot process messages (${this.crashCause()}). Create a new agent to retry.`,
        this.crashInfo?.detail,
      );
    }
    // Drop a cancelled turn before its late result can rewrite the new log.
    if (this.cancelRequestId) this.settleCancelled(this.cancelRequestId);
    const requestId = createId();
    this.activeRequestId = requestId;

    const sessionId = this.config.sessionId;
    const mainLength = this.logStore.length();
    const syncedLength = this.workerSyncedLength.get(sessionId);
    let chatMessages: IMessage[];
    let incrementalSync: AgentWorkerChatPayload['incrementalSync'];
    if (syncedLength !== undefined && syncedLength <= mainLength) {
      // 增量路径（5.0.1）：坐标有效（等于或落后于主日志）。主日志只经
      // result 追加，前缀必然与 worker 缓存一致；落后时把差额一并下发追赶，
      // 缓存若残留上次出错/取消回合的部分尾部，由 worker 端按前缀哈希
      // 校验后裁剪。校验失败时 worker 发 sync-mismatch 换全量，任何分支都
      // 不会静默错位——长会话不再「一次不同步就全量克隆」。
      chatMessages = [];
      incrementalSync = {
        expectedBaseLength: syncedLength,
        newMessages: this.logStore.getMessagesSince(syncedLength),
        prefixHash: syncedLength > 0 ? this.logStore.computeHashUpTo(syncedLength) : '',
      };
    } else {
      chatMessages = [...this.logStore.getAllMessages()];
    }

    const payload: AgentWorkerChatPayload = {
      requestId,
      sessionId,
      requestContext: 'snapshot',
      workspacePath: this.config.workspacePath,
      messages: chatMessages,
      ...(incrementalSync ? { incrementalSync } : {}),
      userInput,
      ...(userMessageId ? { userMessageId } : {}),
      todoSnapshot: getTodoListContext(sessionId) ?? null,
      images,
      settings: this.config.settings,
      providerName: this.config.providerName,
      model: this.config.model,
      systemPrompt: this.config.systemPrompt,
      parameters: this.config.parameters,
      toolDefinitions: this.toolDefinitions,
      runtime: toWorkerRuntimePayload(this.config.runtime),
    };

    const response = await new Promise<IAgentResponse>((resolve, reject) => {
      const streamListener = protectStreamListener(onStreamEvent);
      this.pendingRequests.set(requestId, {
        pendingToolCalls: new PendingToolCalls(),
        stream: streamListener && createAgentStreamBuffer(streamListener, STREAM_DELTA_FLUSH_INTERVAL_MS),
        resolve,
        reject,
      });
      this.postToWorker({ type: 'chat', payload } satisfies MainToAgentWorkerMessage);
    });

    return response;
  }

  async runAppAgent(
    payload: AppAgentPayload,
    onStream?: (event: IChatStreamEvent) => void,
    requestId: string = createId(),
  ): Promise<AppAgentResult> {
    if (this.crashed) {
      throw new WorkerCrashError(
        `Agent worker has crashed (${this.crashCause()}). Create a new agent to retry.`,
        this.crashInfo?.detail,
      );
    }

    if (this.ownsRequest(requestId)) throw new Error('App agent request is already active');
    const aliases = this.tools.appAliases(payload.tools);
    const context = this.transport.kind === 'sidecar' || aliases.length ? appRequestContext({
      settings: this.config.settings, workspacePath: this.config.workspacePath,
      runtime: this.config.runtime, toolDefinitions: this.toolDefinitions.concat(aliases),
    }, payload) : undefined;

    const result = await new Promise<AppAgentResult>((resolve, reject) => {
      const listener = protectStreamListener(onStream);
      this.appAgentRequests.set(requestId, {
        resolve,
        reject,
        idleWindow: createAppAgentIdleWindow(this.config.settings.toolIpcTimeoutMs),
        timeoutTimer: null,
        stream: listener && createAgentStreamBuffer(listener, STREAM_DELTA_FLUSH_INTERVAL_MS),
      });
      this.armAppAgentIdleTimer(requestId);

      this.postToWorker({
        type: 'run-app-agent',
        requestId,
        ...(context ? { context } : {}),
        // D-10：旧实现在此填 payload.mode（'Sidecar 文件闸门用'），但
        // handleRunAppAgent 恒以 mode:'agent' 构建系统提示、从不读取——空转
        // 字段已删。若将来闸门要感知 app 上下文，重新设计字段语义再接线。
        payload,
      } satisfies MainToAgentWorkerMessage);
    });

    return result;
  }

  private armAppAgentIdleTimer(requestId: string, event?: IChatStreamEvent): void {
    const entry = this.appAgentRequests.get(requestId);
    if (!entry) return;
    const idleTimeoutMs = entry.idleWindow(event);
    if (entry.timeoutTimer !== null) clearTimeout(entry.timeoutTimer);
    if (this.permissionWaitActive) {
      entry.timeoutTimer = null;
      return;
    }
    entry.timeoutTimer = setTimeout(() => {
      if (this.appAgentRequests.get(requestId) !== entry) return;
      this.stopAppRequest(requestId, new Error(
        `App agent request timed out (no activity for ${idleTimeoutMs / 1000}s)`,
      ));
    }, idleTimeoutMs);
  }

  cancelAppAgent(requestId: string): void {
    this.stopAppRequest(requestId, new DOMException('App agent was cancelled', 'AbortError'));
  }

  private stopAppRequest(requestId: string, error: Error): void {
    const entry = this.releaseAppRequest(requestId, true);
    if (!entry) return;
    entry.reject(error);
    this.maybeCleanupDetached();
  }

  private releaseAppRequest(requestId: string, cancel = false) {
    const entry = this.appAgentRequests.get(requestId);
    if (!entry) return;
    // Settle ownership before a listener can synchronously cancel or restart.
    this.appAgentRequests.delete(requestId);
    if (entry.timeoutTimer !== null) clearTimeout(entry.timeoutTimer);
    this.tools.abort(requestId);
    if (cancel) this.postToWorker({ type: 'cancel-app-agent', requestId });
    finalizeSubagentRunsForRequest(requestId);
    entry.stream?.finish();
    return entry;
  }

  private readonly ownsRequest = (id: string): boolean =>
    this.pendingRequests.has(id) || this.appAgentRequests.has(id);

  private cancelAllAppAgents(): void {
    for (const requestId of [...this.appAgentRequests.keys()]) this.cancelAppAgent(requestId);
  }

  private rejectAllAppAgentRequests(error: Error): void {
    for (const requestId of [...this.appAgentRequests.keys()]) this.releaseAppRequest(requestId)?.reject(error);
    this.maybeCleanupDetached();
  }

  private readonly handleRuntimeMessage = (message: AgentWorkerToMainMessage) => {
    if (this.destroyed || this.crashed) return;
    // harness/* 出站帧仅存在于 CLI headless 路径（Rust 侧消费），桌面/
    // worker/sidecar 交互永远不会产生；防御性忽略。
    if (
      message.type === 'harness-pong'
      || message.type === 'harness-ready'
      || message.type === 'harness-event'
      || message.type === 'harness-memory-request'
      || message.type === 'harness-memory-finished'
    ) {
      return;
    }

    // App and chat agents can receive the same sidecar frame. Only the
    // requester may send history, acknowledge compaction or drive tools.
    const owner = message.type === 'commit-context-compaction' ? message.chatRequestId
      : 'requestId' in message ? message.requestId : undefined;
    if (owner !== undefined && !this.ownsRequest(owner)
      && !('toolRequestId' in message && this.tools.belongsTo(message.toolRequestId, owner))) {
      return;
    }
    if (message.type === 'sync-mismatch' && message.sessionId !== this.config.sessionId) return;

    // Heartbeats and other requests must not delay an outstanding cancellation.
    if (
      message.type !== 'cancelled' &&
      this.cancelTimer !== null &&
      owner !== undefined && owner === this.cancelRequestId
    ) {
      const pending = this.pendingRequests.get(owner);
      const waitedMs = this.cancelRequestedAt !== null ? Date.now() - this.cancelRequestedAt : 0;
      if (pending && waitedMs < MAX_CANCEL_WAIT_MS) {
        clearTimeout(this.cancelTimer);
        this.cancelTimer = null;
        this.scheduleCancelTermination(owner, pending, Math.min(CANCEL_ACK_GRACE_MS, MAX_CANCEL_WAIT_MS - waitedMs));
      }
    }

    if (message.type === 'pong') {
      this.hasReceivedPong = true;
      this.lastPongAt = Date.now();
      return;
    }

    if (message.type === 'subagent-progress') {
      if (message.action === 'start' && message.agent) {
        startSubagentProgress(
          message.agent,
          message.prompt,
          message.runId,
          this.config.sessionId,
          message.requestId
        );
      } else if (message.action === 'step' && message.step) {
        pushSubagentStep(message.runId, message.step);
      } else if (message.action === 'complete') {
        completeSubagentProgress(message.runId);
      }
      return;
    }

    if (message.type === 'worker-diagnostic') {
      const entry = message.detail
        ? `${message.message} (${message.detail})`
        : message.message;
      this.workerDiagnostics.push(entry);
      if (this.workerDiagnostics.length > MAX_WORKER_DIAGNOSTICS) {
        this.workerDiagnostics.shift();
      }
      console.warn('[AgentWorker] diagnostic:', entry);
      return;
    }

    if (message.type === 'cancelled' ||
      ((message.type === 'result' || message.type === 'error') && message.requestId === this.cancelRequestId)) {
      this.settleCancelled(message.requestId);
      return;
    }

    // The worker releases these waiters when processing cancel-session.
    if (owner === this.cancelRequestId && (
      message.type === 'tool-request' || message.type === 'proxy-chat' ||
      message.type === 'commit-context-compaction' || message.type === 'refresh-bootstrap-request'
    )) return;

    if (message.type === 'sync-mismatch') {
      // worker 缓存前缀校验失败（中途压缩改写后回合失败等罕见路径）：
      // 回传完整日志供原地重建。回合在飞期间主日志不会变化（delta 仅在
      // result 落地），此处快照与挂起 chat 的基准一致。
      this.postToWorker({
        type: 'full-sync-response',
        requestId: message.requestId,
        sessionId: message.sessionId,
        messages: [...this.logStore.getAllMessages()],
      } satisfies MainToAgentWorkerMessage);
      return;
    }

    if (message.type === 'fetch-request') {
      void this.handleFetchRequest(message);
      return;
    }

    if (message.type === 'fetch-cancel') {
      const controller = this.pendingFetchControllers.get(message.fetchId);
      if (controller) {
        try {
          controller.abort();
        } catch {
          // already aborted
        }
      }
      return;
    }

    if (message.type === 'tool-host-activity') {
      this.tools.hostActivity(message);
      return;
    }

    if (message.type === 'cancel-tool-request') {
      this.tools.cancel(message.requestId, message.toolRequestId);
      return;
    }

    if (message.type === 'refresh-bootstrap-request') {
      void this.handleRefreshBootstrapRequest(message.bootstrapRequestId);
      return;
    }

    if (message.type === 'commit-context-compaction') {
      void this.handleCommitContextCompaction(message.request);
      return;
    }

    if (message.type === 'app-agent-stream') {
      const entry = this.appAgentRequests.get(message.requestId);
      if (!entry) return;
      this.armAppAgentIdleTimer(message.requestId, message.event);
      entry.stream?.push(message.event);
      return;
    }

    if (message.type === 'app-agent-result' || message.type === 'app-agent-error') {
      const entry = this.releaseAppRequest(message.requestId);
      if (!entry) return;
      if (message.type === 'app-agent-result') {
        entry.resolve({
          content: message.content,
          reasoningContent: message.reasoningContent,
          steps: message.steps,
        });
      } else {
        const error = new Error(message.error);
        if (message.errorName) error.name = message.errorName;
        entry.reject(error);
      }
      this.maybeCleanupDetached();
      return;
    }

    if (message.type === 'tool-request') {
      const pending = this.pendingRequests.get(message.requestId);
      const owner = pending ?? this.appAgentRequests.get(message.requestId);
      if (owner) void this.tools.run(message, owner, pending?.pendingToolCalls.match(message), pending?.stream?.push);
      return;
    }

    const pending = this.pendingRequests.get(message.requestId);
    if (!pending) {
      return;
    }

    if (message.type === 'stream') {
      this.scheduleStreamSnapshot();
      pending.pendingToolCalls.observe(message.event);
      pending.stream?.push(message.event);
      return;
    }

    if (message.type === 'proxy-chat') {
      const ProviderClass = message.config.format === 'claude' ? ClaudeProvider : OpenAIProvider;
      const provider = new ProviderClass({
        apiKey: message.config.apiKey,
        ...(message.config.baseURL ? { baseURL: message.config.baseURL } : {}),
      });
      provider.chat(message.chatRequest as IChatRequest)
        .then((resp) => {
          this.postToWorker({
            type: 'proxy-chat-response',
            proxyChatId: message.proxyChatId,
            success: true,
            result: resp,
          } satisfies MainToAgentWorkerMessage);
        })
        .catch((error) => {
          this.postToWorker({
            type: 'proxy-chat-response',
            proxyChatId: message.proxyChatId,
            success: false,
            error: error instanceof Error ? error.message : String(error),
          } satisfies MainToAgentWorkerMessage);
        });
      return;
    }

    this.releaseChatRequest(message.requestId, pending);
    if (message.type === 'result') {
      let apply: Promise<unknown>;
      if (message.compacted && message.fullMessages) {
        // Mid-loop compaction replaced the worker log this turn: adopt the
        // compacted epoch wholesale instead of appending deltas, whose indices no
        // longer align after the worker reset its log.
        try {
          this.logStore.replaceMessages(message.fullMessages);
          apply = Promise.resolve();
        } catch (error) {
          apply = Promise.reject(error);
        }
      } else {
        apply = this.logStore.appendBatch(message.deltaMessages);
      }
      void apply.then(() => {
        // Record the worker's authoritative log length so the next chat can sync
        // incrementally (only when it matches this.logStore.length()).
        this.workerSyncedLength.set(this.config.sessionId, message.logLength);
        pending.resolve(message.response);
      }, (error) => {
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }

    // 保留同步坐标（同 cancelled 分支）：出错回合在缓存里的残留尾部由下次
    // 增量的前缀哈希校验裁剪；若回合中途压缩改写过缓存，哈希不一致会触发
    // sync-mismatch 全量重建兜底。
    pending.reject(reconstructWorkerError(message));
  };

  private handleCrash(message: string, detail?: string, unresponsive = false): void {
    if (this.crashed) return;
    this.crashed = true;
    this.crashInfo = { message, detail };
    const cancelledId = this.cancelRequestId;
    this.clearCancelTimer();
    this.clearHeartbeat();
    this.clearSnapshotTimer();
    this.tools.abort();
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (activeInstance === this) activeInstance = null;
    // Capture live state synchronously: writeCrashLog awaits a dynamic import,
    // by which time the rejection loops below have already drained the maps.
    const crashReport = {
      message,
      detail,
      pendingChatRequests: this.pendingRequests.size,
      pendingAppAgentRequests: this.appAgentRequests.size,
      msSinceLastPong: this.lastPongAt > 0 ? Date.now() - this.lastPongAt : -1,
      visibilityState:
        typeof document !== 'undefined' ? document.visibilityState : 'unavailable',
    };
    if (!cancelledId) {
      console.error('[AgentWorker] crashed:', message, detail ?? '');
      void this.writeCrashLog(crashReport);
    }

    const error = new WorkerCrashError(message, detail);
    for (const [requestId, pending] of this.pendingRequests) {
      this.releaseChatRequest(requestId, pending);
      pending.reject(requestId === cancelledId ? new DOMException('Agent was terminated', 'AbortError') : error);
    }
    this.activeRequestId = null;

    this.abortAllPendingFetches();

    // 崩溃后 worker 已 terminate：解除订阅，避免后续 permission-wait 回调
    // 再向已终止的 worker 投递（postToWorker 也会拦截，但解除更干净）。
    this.unsubscribePermissionWait?.();
    this.unsubscribePermissionWait = null;

    try {
      this.transport.terminate({ kill: true, unresponsive });
    } catch {
      // already terminated
    }
    this.rejectAllAppAgentRequests(error);
  }

  private abortAllPendingFetches(): void {
    for (const [, controller] of this.pendingFetchControllers) {
      try {
        controller.abort();
      } catch {
        // already aborted
      }
    }
    this.pendingFetchControllers.clear();
  }

  /** Best-effort crash report on disk so release builds (no devtools) can be
   *  post-mortemed: .CodePapr/logs/agent-worker-crash-<timestamp>.log */
  private async writeCrashLog(report: {
    message: string;
    detail?: string;
    pendingChatRequests: number;
    pendingAppAgentRequests: number;
    msSinceLastPong: number;
    visibilityState: string;
  }): Promise<void> {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const now = new Date();
      const stamp = now.toISOString().replace(/[:.]/g, '-');
      const lines = [
        `time: ${now.toISOString()}`,
        `message: ${report.message}`,
        `detail: ${report.detail ?? 'n/a'}`,
        `sessionId: ${this.config.sessionId}`,
        `pendingChatRequests: ${report.pendingChatRequests}`,
        `pendingAppAgentRequests: ${report.pendingAppAgentRequests}`,
        `msSinceLastPong: ${report.msSinceLastPong}`,
        `visibilityState: ${report.visibilityState}`,
        `userAgent: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'}`,
      ];
      if (this.workerDiagnostics.length > 0) {
        lines.push('workerDiagnostics:');
        for (const entry of this.workerDiagnostics) {
          lines.push(`  - ${entry}`);
        }
      }
      await invoke('write_text_file', {
        workspacePath: this.config.workspacePath,
        relativePath: `.CodePapr/logs/agent-worker-crash-${stamp}.log`,
        content: `${lines.join('\n')}\n`,
      });
    } catch {
      // best-effort only — never disrupt crash recovery
    }
  }

  private async handleRefreshBootstrapRequest(bootstrapRequestId: string): Promise<void> {
    if (!this.config.onRefreshBootstrap) {
      this.postToWorker({
        type: 'refresh-bootstrap-response',
        bootstrapRequestId,
        success: true,
        bootstrap: null,
      } satisfies MainToAgentWorkerMessage);
      return;
    }
    try {
      const bootstrap = await this.config.onRefreshBootstrap();
      this.postToWorker({
        type: 'refresh-bootstrap-response',
        bootstrapRequestId,
        success: true,
        bootstrap: bootstrap ?? null,
      } satisfies MainToAgentWorkerMessage);
    } catch (err) {
      this.postToWorker({
        type: 'refresh-bootstrap-response',
        bootstrapRequestId,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies MainToAgentWorkerMessage);
    }
  }

  private async handleCommitContextCompaction(
    request: import('./agentWorkerProtocol').CommitContextCompactionRequest
  ): Promise<void> {
    const respond = (
      success: boolean,
      extra?: { generation?: number; compactionId?: string; error?: string }
    ): void => {
      this.postToWorker({
        type: 'commit-context-compaction-response',
        requestId: request.requestId,
        success,
        ...extra,
      } satisfies MainToAgentWorkerMessage);
    };

    if (!this.config.onMidLoopCompactionCommit) {
      respond(false, { error: '主线程未接线压缩提交回调' });
      return;
    }
    try {
      await this.config.onMidLoopCompactionCommit(request.commit);
      const payload = request.commit.checkpointMessage.contextCheckpoint;
      respond(true, {
        compactionId: payload?.compactionId,
        generation: payload?.generation,
      });
    } catch (err) {
      respond(false, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async handleFetchRequest(message: {
    fetchId: string;
    url: string;
    method: string;
    headers: Array<[string, string]>;
    body: Uint8Array | null;
  }): Promise<void> {
    const { fetchId, url, method, headers, body } = message;
    const fetchFn = getGlobalFetchFn();
    const controller = new AbortController();
    this.pendingFetchControllers.set(fetchId, controller);

    const requestHeaders = new Headers();
    for (const [name, value] of headers) {
      try {
        requestHeaders.set(name, value);
      } catch {
        // invalid header name/value - skip
      }
    }

    try {
      const response = await fetchFn(url, {
        method,
        headers: requestHeaders,
        body: body ? (body as unknown as BodyInit) : undefined,
        signal: controller.signal,
      });

      this.postToWorker({
        type: 'fetch-response-start',
        fetchId,
        status: response.status,
        statusText: response.statusText,
        headers: Array.from(response.headers.entries()),
      } satisfies MainToAgentWorkerMessage);

      if (!this.pendingFetchControllers.has(fetchId)) {
        // Cancelled while waiting for response headers; stop reading.
        return;
      }

      const reader = response.body?.getReader();
      if (reader) {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (!value) {
              continue;
            }
            // Copy into a fresh buffer so we can safely transfer it without
            // detaching a shared backing buffer (some fetch implementations
            // return sub-views).
            const chunk = (value instanceof Uint8Array ? value : new Uint8Array(value)).slice();
            this.postToWorker(
              {
                type: 'fetch-response-chunk',
                fetchId,
                chunk,
              } satisfies MainToAgentWorkerMessage,
              [chunk.buffer]
            );
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // reader already released
          }
        }
      }

      if (this.pendingFetchControllers.has(fetchId)) {
        this.postToWorker({
          type: 'fetch-response-end',
          fetchId,
        } satisfies MainToAgentWorkerMessage);
      }
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (this.pendingFetchControllers.has(fetchId)) {
        this.postToWorker({
          type: 'fetch-response-error',
          fetchId,
          error: errorMessage,
        } satisfies MainToAgentWorkerMessage);
      }
    } finally {
      this.pendingFetchControllers.delete(fetchId);
    }
  }

  private scheduleStreamSnapshot(): void {
    if (!this.config.onStreamSnapshot) return;
    if (this.snapshotTimerId !== null) return;
    this.snapshotTimerId = setTimeout(() => {
      this.snapshotTimerId = null;
      this.config.onStreamSnapshot?.();
    }, STREAM_SNAPSHOT_INTERVAL_MS);
  }

  private clearSnapshotTimer(): void {
    if (this.snapshotTimerId !== null) {
      clearTimeout(this.snapshotTimerId);
      this.snapshotTimerId = null;
    }
  }

  private clearCancelTimer(requestId?: string): void {
    if (requestId !== undefined && this.cancelRequestId !== requestId) return;
    if (this.cancelTimer !== null) {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
    this.cancelRequestedAt = null;
    this.cancelRequestId = null;
  }
}
