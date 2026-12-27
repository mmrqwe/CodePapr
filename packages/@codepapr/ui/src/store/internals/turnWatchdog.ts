import type { AgentRuntimeHandle } from '../../agent/WorkerBackedAgent';
import { getTranslation } from '../../utils/i18n';
import { isPermissionWaitActive } from '../permissionStore';
import { appendInfoMessage, finishCancelledTurn } from './messageMutators';
import { saveCurrentProjectState } from './projectSnapshot';
import { shouldUseSidecarAgentRuntime } from './providerFactory';
import { cancelSessionAndInvalidate } from './sessionAgent';
import type { Settings, StoreGet, StoreSet } from './types';

// The runtime normally settles first. Its ACK can be lost even after cancellation.
const IDLE_MS = 330_000;
const CANCEL_GRACE_MS = 30_000;

/** N6：空闲看门狗不得误杀五类合法等待：
 *  1. 权限确认弹窗——permissionStore 设计为无限期等待用户决策（与 worker 层
 *     的「权限等待不限时」一致），弹窗停留超过看门狗阈值时必须推迟触发；
 *  2. 静默长工具执行——无流事件输出的工具由工具自身的 IPC 超时兜底
 *     （toolIpcTimeoutMs / graph / task），看门狗在工具在飞时必须推迟触发；
 *  3. 页面不可见——仅 Worker 回退路径：WKWebView 后台会冻结 JS。Sidecar
 *     是独立 Node 进程，隐藏页面不得推迟看门狗。
 *  4. 在飞 chat 请求——模型静默由 worker 层 chatIdle / streamIdle / 重连负责。
 *     大上下文 TTFB 长、keepalive 保活、mid-loop 压缩期间都可能长时间没有
 *     事件，凭「无事件」强杀会把正常的长模型等待误杀。
 *  5. 在飞 app-agent 请求——嵌套子代理运行同样只在运行时层结算。
 *  上述情况返回 true，调用方应重新武装看门狗而不是强制恢复。 */
export function shouldDeferIdleWatchdog(
  agent:
    | Pick<
        AgentRuntimeHandle,
        | 'hasInflightToolExecutions'
        | 'hasInflightChatRequests'
        | 'hasActiveAppAgentRequests'
        | 'isolatedFromWebKit'
      >
    | null
    | undefined,
): boolean {
  if (isPermissionWaitActive()) return true;
  if (agent?.hasInflightToolExecutions?.()) return true;
  if (agent?.hasInflightChatRequests?.()) return true;
  if (agent?.hasActiveAppAgentRequests?.()) return true;
  const hiddenPageBlocksWorker =
    typeof document !== 'undefined' && document.visibilityState === 'hidden';
  if (hiddenPageBlocksWorker && !agent?.isolatedFromWebKit?.() && !shouldUseSidecarAgentRuntime()) {
    return true;
  }
  return false;
}

function waitUntilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    if (signal.aborted) cancel();
  });
}

interface TurnWatchdogOptions {
  set: StoreSet;
  get: StoreGet;
  lang: Settings['lang'];
  isCurrent: () => boolean;
}

export function createTurnWatchdog({ get, set, lang, isCurrent }: TurnWatchdogOptions) {
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const forceRelease = new AbortController();
  let started = false;
  let committing = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function arm() {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(onIdle, IDLE_MS);
  }

  function onIdle() {
    timer = undefined;
    if (signal.aborted || !isCurrent() || !get().isLoading) return;
    if (committing || shouldDeferIdleWatchdog(get()._agent)) {
      arm();
      return;
    }

    const sid = get().loadingSessionId ?? get().activeSessionId;
    if (sid) get().setQueuePaused(sid, true);
    set({ _stopRequestedSeq: get()._stopRequestedSeq + 1 });
    cancellation.abort();
    forceRelease.abort();
    cancelSessionAndInvalidate(get, set);
    finishCancelledTurn(set, sid);
    if (sid) {
      const t = getTranslation(lang ?? 'zh-CN');
      appendInfoMessage(set, started ? t.idleWatchdogStopped : t.idleWatchdogStartupStopped, sid, { resetLoading: false });
    }
    saveCurrentProjectState(get());
  }

  // A sleeping WebView may run overdue timers before delivering queued tool requests.
  function onVisibilityChange() {
    if (timer !== undefined && document.visibilityState === 'visible') arm();
  }

  async function waitForChat<T>(agent: AgentRuntimeHandle, chat: Promise<T>): Promise<T> {
    started = true;
    // A normal stop gives the runtime time to settle. Never detach an outstanding
    // tool or a compaction write, even if the caller has changed workspaces.
    let grace: ReturnType<typeof setTimeout> | undefined;
    const startGrace = () => {
      grace = setTimeout(() => {
        if (committing || agent.hasInflightToolExecutions?.()) startGrace();
        else forceRelease.abort();
      }, CANCEL_GRACE_MS);
    };
    if (signal.aborted) startGrace();
    else signal.addEventListener('abort', startGrace, { once: true });
    try {
      return await waitUntilAborted(chat, forceRelease.signal);
    } finally {
      clearTimeout(grace);
      signal.removeEventListener('abort', startGrace);
    }
  }

  async function duringCommit(write: () => Promise<void>) {
    committing++;
    try {
      await write();
    } finally {
      committing--;
    }
  }

  return {
    cancellation, arm, waitForChat, duringCommit,
    waitForStartupRead: <T>(read: Promise<T>) => waitUntilAborted(read, signal),
    listen() {
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibilityChange);
    },
    dispose() {
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
