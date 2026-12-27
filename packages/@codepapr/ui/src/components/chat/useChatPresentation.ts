import { useLayoutEffect, useMemo, useRef } from 'react';
import type { UIMessage } from '../../store/agentStore';
import { computeRoundStartIndices } from '../../utils/messageWindow';
import { buildExecutionProcessGroups, type ExecutionProcessGroup } from './utils';

interface Presentation {
  source: UIMessage[];
  /** Full readable history for speech, including intermediate responses. */
  visibleMessages: UIMessage[];
  /** Exactly the messages contributing height to the scroll window. */
  renderMessages: UIMessage[];
  roundStarts: number[];
  processGroupsBySummaryId: Map<string, ExecutionProcessGroup>;
  foldedSummaryByMessageId: Map<string, string>;
  latestPlanAssistantMessageId: string | null;
  streamingMessage?: UIMessage;
}

function isVisible(message: UIMessage) {
  return !message.hidden && !(message.synthetic && message.carryForwardInContext);
}

function isStreaming(message: UIMessage) {
  return message.role === 'assistant' && message.isStreaming;
}

function isTailUpdate(previous: Presentation, next: UIMessage[]): boolean {
  const last = next.length - 1;
  const tail = next[last];
  if (
    !tail || !isStreaming(tail) || !isVisible(tail)
    || previous.source.length !== next.length
    || previous.streamingMessage !== previous.source[last]
    || previous.streamingMessage.id !== tail.id
  ) return false;
  // Store updates are immutable. Check the entire prefix so a concurrent edit,
  // restore or session switch can never reuse another history's folded groups.
  for (let i = 0; i < last; i++) {
    if (previous.source[i] !== next[i]) return false;
  }
  return true;
}

function replaceLast(messages: UIMessage[], tail: UIMessage) {
  const updated = messages.slice();
  updated[updated.length - 1] = tail;
  return updated;
}

export function buildChatPresentation(source: UIMessage[], previous?: Presentation): Presentation {
  if (previous && isTailUpdate(previous, source)) {
    const streamingMessage = source[source.length - 1];
    const visibleMessages = replaceLast(previous.visibleMessages, streamingMessage);
    return {
      ...previous, source, streamingMessage, visibleMessages,
      renderMessages: previous.visibleMessages === previous.renderMessages
        ? visibleMessages
        : replaceLast(previous.renderMessages, streamingMessage),
    };
  }

  const visibleMessages = source.filter(isVisible);
  const processGroupsBySummaryId = new Map<string, ExecutionProcessGroup>();
  const foldedSummaryByMessageId = new Map<string, string>();
  for (const group of buildExecutionProcessGroups(visibleMessages)) {
    processGroupsBySummaryId.set(group.summaryMessageId, group);
    for (const message of group.messages) foldedSummaryByMessageId.set(message.id, group.summaryMessageId);
  }
  const renderMessages = foldedSummaryByMessageId.size
    ? visibleMessages.filter((message) => !foldedSummaryByMessageId.has(message.id))
    : visibleMessages;
  let latestPlanAssistantMessageId = null;
  for (let i = visibleMessages.length - 1; i >= 0; i--) {
    const message = visibleMessages[i];
    if (message.role === 'assistant' && message.workMode === 'plan' && !message.synthetic && !message.isStreaming) {
      latestPlanAssistantMessageId = message.id;
      break;
    }
  }
  return {
    source, visibleMessages, renderMessages, processGroupsBySummaryId,
    foldedSummaryByMessageId, latestPlanAssistantMessageId,
    roundStarts: computeRoundStartIndices(renderMessages),
    streamingMessage: visibleMessages.find(isStreaming),
  };
}

export function useChatPresentation(messages: UIMessage[]) {
  const last = useRef<Presentation | undefined>(undefined);
  const presentation = useMemo(() => buildChatPresentation(messages, last.current), [messages]);
  useLayoutEffect(() => { last.current = presentation; }, [presentation]);
  return presentation;
}
