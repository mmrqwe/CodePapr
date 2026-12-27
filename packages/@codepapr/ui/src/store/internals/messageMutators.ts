import { Serializer } from '@codepapr/core';
import { createId } from '../../utils/createId';
import type { AgentRuntimeStreamEvent } from '../../agent/WorkerBackedAgent';
import type { AgentState, StoreSet, UIMessage, UIToolInvocation } from './types';

/** Only the active session owns the flat mirror. Missing background rows were
 *  evicted or never loaded. Recreating them would overwrite the full DB history. */
export function loadedSessionMessages(state: AgentState, id: string): UIMessage[] | undefined {
  return state.sessionMessages[id] ??
    (state.activeSessionId === id && !state.sessionMessagesLoading ? state.messages : undefined);
}

function appendNotice(
  set: StoreSet, message: UIMessage, sessionId: string | null | undefined, resetLoading: boolean,
) {
  set((state) => {
    const id = sessionId ?? state.activeSessionId;
    const finish = resetLoading && (!state.loadingSessionId || id === state.loadingSessionId)
      ? { isLoading: false, loadingSessionId: null } : {};
    if (!id || !state.sessions.some((session) => session.id === id)) return finish;
    const history = loadedSessionMessages(state, id);
    if (!history) return finish;
    const next = [...history, message];
    return {
      ...finish,
      messages: state.activeSessionId === id ? next : state.messages,
      sessionMessages: { ...state.sessionMessages, [id]: next },
    };
  });
}

export function appendErrorMessage(set: StoreSet, content: string, sessionId?: string | null): void {
  appendNotice(set, { id: createId(), role: 'error', content, timestamp: Date.now() }, sessionId, true);
}

/** Display-only feedback. Local commands that can overlap a running turn
 *  must not reset its loading state. */
export function appendInfoMessage(
  set: StoreSet,
  content: string,
  sessionId?: string | null,
  options?: { resetLoading?: boolean },
): void {
  appendNotice(set, {
    id: createId(), role: 'assistant', content, timestamp: Date.now(),
    synthetic: true, carryForwardInContext: false,
  }, sessionId, options?.resetLoading !== false);
}

/** 从会话消息数组中移除指定消息（按 ID，幂等）。
 *  压缩提交失败回滚用：失败的 checkpoint 消息不得留在数组里，
 *  否则维护守卫会把它当作未结算压缩，永久跳过 surface 维护。 */
export function removeMessageById(set: StoreSet, sessionId: string, messageId: string): void {
  set((s) => {
    const current = s.sessionMessages[sessionId];
    if (!current || !current.some((message) => message.id === messageId)) {
      return {};
    }
    const nextMessages = current.filter((message) => message.id !== messageId);
    return {
      messages: s.activeSessionId === sessionId ? nextMessages : s.messages,
      sessionMessages: { ...s.sessionMessages, [sessionId]: nextMessages },
    };
  });
}

export function updateSessionMessage(
  set: StoreSet,
  sessionId: string,
  messageId: string,
  updater: (message: UIMessage) => UIMessage,
  following?: UIMessage,
): void {
  set((state) => {
    if (!state.sessions.some((session) => session.id === sessionId)) return state;
    const history = loadedSessionMessages(state, sessionId);
    if (!history) return state;
    // Usually last, sometimes just before a diagnostic or a local command notice.
    let index = history.length - 1;
    while (index >= 0 && history[index].id !== messageId) index--;
    if (index < 0) return state;

    const current = history[index];
    const next = updater(current);
    if (next === current && !following) return state;
    const messages = history.slice();
    messages[index] = next;
    if (following) messages.push(following);
    return {
      messages: sessionId === state.activeSessionId ? messages : state.messages,
      sessionMessages: { ...state.sessionMessages, [sessionId]: messages },
    };
  });
}

export function applyToolStreamEvent(
  message: UIMessage,
  event: Extract<AgentRuntimeStreamEvent, { type: 'tool-call-start' | 'tool-call-progress' | 'tool-call-end' }>
): UIMessage {
  const currentInvocations = message.toolInvocations ?? [];

  const resolveInvocationIndex = (): number => {
    if ('toolCallId' in event && typeof event.toolCallId === 'string') {
      const exactIndex = currentInvocations.findIndex((invocation) => invocation.id === event.toolCallId);
      if (exactIndex >= 0) {
        return exactIndex;
      }
      // toolCallId 是权威标识：带了 id 却没命中任何 invocation 时，绝不能退回
      // "仅按工具名"匹配——那会把事件错配到同名的其它调用上（例如 question
      // 中断补发的占位 end 事件会污染同批已执行的同名工具结果）。此时应返回
      // -1 走"新建 invocation"分支。名字兜底只留给缺 toolCallId 的旧/兜底路径。
      if (event.toolCallId !== '') {
        return -1;
      }
    }

    const eventArguments = 'arguments' in event ? Serializer.stringify(event.arguments ?? {}) : null;
    for (let index = currentInvocations.length - 1; index >= 0; index -= 1) {
      const invocation = currentInvocations[index];
      if (
        invocation?.name === event.toolName &&
        (eventArguments === null || Serializer.stringify(invocation.arguments ?? {}) === eventArguments)
      ) {
        return index;
      }
    }

    return -1;
  };

  const existingIndex = resolveInvocationIndex();

  const deriveMessageStatusText = (toolInvocations: UIToolInvocation[]): string | undefined => {
    const runningInvocation = [...toolInvocations].reverse().find(
      (invocation) => invocation.status === 'running' && invocation.statusText?.trim()
    );
    return runningInvocation?.statusText;
  };

  if (event.type === 'tool-call-start') {
    const nextInvocation: UIToolInvocation = {
      id: event.toolCallId,
      name: event.toolName,
      arguments: event.arguments,
      status: 'running',
    };

    if (existingIndex === -1) {
      const nextToolInvocations = [...currentInvocations, nextInvocation];
      return {
        ...message,
        statusText: deriveMessageStatusText(nextToolInvocations),
        toolInvocations: nextToolInvocations,
      };
    }

    const nextToolInvocations = currentInvocations.map((invocation, index) =>
      index === existingIndex ? nextInvocation : invocation
    );
    return {
      ...message,
      statusText: deriveMessageStatusText(nextToolInvocations),
      toolInvocations: nextToolInvocations,
    };
  }

  if (event.type === 'tool-call-progress') {
    if (existingIndex === -1) {
      const created: UIToolInvocation = {
        id: event.toolCallId || '',
        name: event.toolName,
        arguments: event.arguments,
        status: 'running',
        statusText: event.statusText,
        output: typeof event.output === 'string' ? event.output : undefined,
      };
      const nextToolInvocations = [...currentInvocations, created];
      return {
        ...message,
        statusText: event.statusText ?? deriveMessageStatusText(nextToolInvocations),
        toolInvocations: nextToolInvocations,
      };
    }

    const nextToolInvocations = currentInvocations.map((invocation, index) =>
      index === existingIndex
        ? {
            ...invocation,
            arguments: event.arguments ?? invocation.arguments,
            statusText: event.statusText ?? invocation.statusText,
            output: typeof event.output === 'string' ? event.output : invocation.output,
          }
        : invocation
    );

    return {
      ...message,
      statusText: event.statusText ?? deriveMessageStatusText(nextToolInvocations),
      toolInvocations: nextToolInvocations,
    };
  }

  const baseInvocation: UIToolInvocation =
    existingIndex === -1
      ? {
          id: event.toolCallId,
          name: event.toolName,
          // 占位 end 事件（question/取消中断）携带原始参数；缺失时保持旧行为
          arguments: event.arguments ?? {},
          status: event.success ? 'success' : 'error',
        }
      : currentInvocations[existingIndex]!;
  const nextInvocation: UIToolInvocation = {
    ...baseInvocation,
    name: event.toolName,
    status: event.success ? 'success' : 'error',
    statusText: undefined,
    output: event.output ?? baseInvocation.output,
    contextContent: event.contextContent ?? baseInvocation.contextContent,
    contextSummary: event.contextSummary ?? baseInvocation.contextSummary,
    ...(event.error ? { error: event.error } : {}),
    ...(event.subagentToolInvocations ? { subagentToolInvocations: event.subagentToolInvocations } : {}),
    ...(typeof event.durationMs === 'number' && event.durationMs > 0 ? { durationMs: event.durationMs } : {}),
  };

  if (existingIndex === -1) {
    const nextToolInvocations = [...currentInvocations, nextInvocation];
    return {
      ...message,
      statusText: deriveMessageStatusText(nextToolInvocations),
      toolInvocations: nextToolInvocations,
    };
  }

  const nextToolInvocations = currentInvocations.map((invocation, index) =>
    index === existingIndex ? nextInvocation : invocation
  );
  return {
    ...message,
    statusText: deriveMessageStatusText(nextToolInvocations),
    toolInvocations: nextToolInvocations,
  };
}

export function appendSessionMessages(
  set: StoreSet,
  sessionId: string,
  newMessages: UIMessage[]
): void {
  set((s) => {
    // 会话已删除时禁止写入（与 appendErrorMessage 一致，防孤儿条目复活）。
    if (!s.sessions.some((x) => x.id === sessionId)) {
      return {};
    }
    const currentSessionMessages = loadedSessionMessages(s, sessionId);
    if (!currentSessionMessages) return s;
    const nextMessages = [...currentSessionMessages, ...newMessages];

    return {
      messages: sessionId === s.activeSessionId ? nextMessages : s.messages,
      sessionMessages: {
        ...s.sessionMessages,
        [sessionId]: nextMessages,
      },
    };
  });
}

/** N10：取消/出错收尾时把仍显示"执行中"的工具调用标记为已取消。
 *  取消后晚到的 tool-call-end 事件会被丢弃（pending 请求已移除），
 *  不清理的话 UI 永远显示琥珀色脉冲点。 */
export function finalizeCancelledToolInvocations(message: UIMessage): UIMessage {
  const invocations = message.toolInvocations;
  if (!invocations || !invocations.some((inv) => inv.status === 'running')) {
    return message;
  }
  return {
    ...message,
    statusText: undefined,
    toolInvocations: invocations.map((inv) =>
      inv.status === 'running'
        ? { ...inv, status: 'cancelled' as const, statusText: undefined }
        : inv
    ),
  };
}

/** Release only the turn that owns the visible or cached rows. */
export function finishCancelledTurn(set: StoreSet, id: string | null): void {
  const timestamp = Date.now();
  set((state) => {
    if (state.loadingSessionId && state.loadingSessionId !== id) return state;
    const finish = { isLoading: false, loadingSessionId: null };
    const target = id ?? state.activeSessionId;
    if (!target || !state.sessions.some((session) => session.id === target)) return finish;
    const history = loadedSessionMessages(state, target);
    if (!history) return finish;
    const next = history.map((message) => finalizeCancelledToolInvocations(
      message.isStreaming ? { ...message, isStreaming: false, statusText: undefined, timestamp } : message,
    ));
    return {
      ...finish,
      messages: state.activeSessionId === target ? next : state.messages,
      sessionMessages: { ...state.sessionMessages, [target]: next },
    };
  });
}

export function cleanupStreamingAssistantMessage(
  set: StoreSet,
  sessionId: string,
  messageId: string
): void {
  set((s) => {
    const currentSessionMessages = loadedSessionMessages(s, sessionId);
    if (!currentSessionMessages) return s;
    const target = currentSessionMessages.find((message) => message.id === messageId);
    if (!target) {
      return {};
    }

    const shouldRemove =
      !target.content &&
      !target.reasoningContent &&
      (!target.toolInvocations || target.toolInvocations.length === 0);
    const nextMessages = shouldRemove
      ? currentSessionMessages.filter((message) => message.id !== messageId)
      : currentSessionMessages.map((message) =>
          message.id === messageId
            ? finalizeCancelledToolInvocations({ ...message, isStreaming: false })
            : message
        );

    return {
      messages: sessionId === s.activeSessionId ? nextMessages : s.messages,
      sessionMessages: {
        ...s.sessionMessages,
        [sessionId]: nextMessages,
      },
    };
  });
}

export function mergeMessageText(
  current: string | undefined,
  incoming: string | undefined
): string | undefined {
  const currentText = current?.trim() ? current : undefined;
  const incomingText = incoming?.trim() ? incoming : undefined;

  if (!currentText) return incomingText;
  if (!incomingText) return currentText;
  if (currentText.includes(incomingText)) return currentText;
  if (incomingText.includes(currentText)) return incomingText;

  return `${currentText}\n\n${incomingText}`;
}

export function appendStreamingAssistantMessage(
  set: StoreSet,
  sessionId: string,
  message: UIMessage
): void {
  appendSessionMessages(set, sessionId, [message]);
}
