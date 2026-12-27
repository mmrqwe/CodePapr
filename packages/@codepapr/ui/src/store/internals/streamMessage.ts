import { isReasoningPlaceholderEcho } from '@codepapr/api';
import type { AgentRuntimeStreamEvent } from '../../agent/WorkerBackedAgent';
import type { getTranslation } from '../../utils/i18n';
import { applyToolStreamEvent, mergeMessageText } from './messageMutators';
import type { UIMessage } from './types';

export type CommittedText = Pick<UIMessage, 'content' | 'reasoningContent' | 'displayReasoningContent'>;
type Translation = ReturnType<typeof getTranslation>;

export function applyStreamEvent(
  message: UIMessage,
  event: AgentRuntimeStreamEvent,
  t: Translation,
  committed?: CommittedText,
): UIMessage {
  switch (event.type) {
    case 'assistant-round-complete': {
      const reasoning = mergeMessageText(message.reasoningContent, event.reasoningContent);
      const toolsContinue = event.hasToolCalls === true;
      return {
        ...message,
        content: mergeMessageText(message.content, event.content) ?? '',
        // 占位符可能已经由 reasoning-delta 写入，即使最终响应已过滤也需检查。
        reasoningContent: isReasoningPlaceholderEcho(reasoning) ? undefined : reasoning,
        isStreaming: toolsContinue,
        statusText: toolsContinue ? t.agentContinuing : undefined,
        ...(event.durationMs && event.durationMs > 0 ? { durationMs: event.durationMs } : {}),
      };
    }
    case 'stream-wait': {
      const seconds = Math.max(1, Math.round(event.waitMs / 1000));
      const statusText = t.streamWaitStatus.replace('{seconds}', String(seconds));
      return message.statusText === statusText ? message : { ...message, statusText };
    }
    case 'content-delta':
    case 'reasoning-delta': {
      if (!event.delta) return message;
      const field = event.type === 'content-delta' ? 'content' : 'reasoningContent';
      return {
        ...message,
        [field]: (message[field] ?? '') + event.delta,
        statusText: message.isStreaming ? undefined : message.statusText,
      };
    }
    case 'request-retry':
    case 'stream-restart': {
      // 连接失败没有新输出。流重连只撤回失败请求的增量，保留之前已完成的续写段。
      const reset = event.type === 'stream-restart' ? {
        content: committed?.content ?? '',
        reasoningContent: committed?.reasoningContent,
        displayReasoningContent: committed?.displayReasoningContent,
      } : {};
      const counter = event.maxRetries === undefined
        ? String(event.attempt)
        : `${event.attempt}/${event.maxRetries}`;
      return {
        ...message, ...reset, isStreaming: true,
        statusText: `${t.reconnectingStatus} (${counter})…`,
      };
    }
    case 'round-retry': {
      const base = event.reason === 'length-continue' ? t.continuingOutputStatus : t.emptyResponseRetryStatus;
      return { ...message, isStreaming: true, statusText: `${base} (${event.attempt})…` };
    }
    case 'context-compaction-blocked':
      return { ...message, isStreaming: true, statusText: t.compactionBlockedStatus };
    case 'tool-call-start':
    case 'tool-call-progress':
    case 'tool-call-end':
      return applyToolStreamEvent(message, event);
    default:
      return message;
  }
}
