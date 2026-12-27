import type { ICacheStatistics } from '@codepapr/types';
import type { AgentRuntimeStreamEvent } from '../../agent/WorkerBackedAgent';
import type { WorkMode } from '../../utils/agentPrompts';
import type { UsageByTier } from '../../utils/agentUsage';
import { createId } from '../../utils/createId';
import { getTranslation, type Lang } from '../../utils/i18n';
import type { TaskModelRoute } from '../../utils/modelRouting';
import {
  clearStreamStallRecord, noteStreamWait, recordStreamCompletion, recordStreamRetry,
} from '../../utils/streamStallLog';
import {
  appendInfoMessage, appendStreamingAssistantMessage, cleanupStreamingAssistantMessage,
  loadedSessionMessages, updateSessionMessage,
} from './messageMutators';
import { applyStreamEvent, type CommittedText } from './streamMessage';
import type { StoreGet, StoreSet, UIMessage } from './types';

interface StreamOptions {
  set: StoreSet;
  get: StoreGet;
  sessionId: string;
  workspacePath: string;
  mode: WorkMode;
  lang?: Lang;
  isCurrent: () => boolean;
  activity: () => void;
}

export interface PassStats {
  modelMs: number;
  toolMs: number;
  startedTools: boolean;
  measured?: ICacheStatistics;
  measuredSubagents?: UsageByTier;
}

/** 一个回答可含多次 chat（崩溃恢复、模型回退）和多轮工具调用。 */
export function createAssistantStream({
  set, get, sessionId, workspacePath, mode, lang, isCurrent, activity,
}: StreamOptions) {
  const t = getTranslation(lang);
  let id = '';
  let step = 1;

  function bubble(route: TaskModelRoute): UIMessage {
    return {
      id, role: 'assistant', workMode: mode, agentStep: step, timestamp: Date.now(),
      content: '', reasoningContent: '', modelTier: route.tier, modelName: route.model,
      isStreaming: true, statusText: t.streamingStatus,
    };
  }

  function openPass(route: TaskModelRoute) {
    let closed = false;
    let committed: CommittedText | undefined;
    const stats: PassStats = { modelMs: 0, toolMs: 0, startedTools: false };
    const context = () => ({ workspacePath, sessionId, messageId: id, modelName: route.model, modelTier: route.tier });

    function onStream(event: AgentRuntimeStreamEvent) {
      if (closed || !isCurrent()) return;
      activity();
      switch (event.type) {
        case 'request-usage':
          stats.measured = event.cumulativeCacheStats;
          stats.measuredSubagents = event.subagentCacheStatsByTier ?? stats.measuredSubagents;
          return;
        case 'request-context':
          set({ _latestContextSnapshot: { sessionId, snapshot: event.snapshot } });
          return;
        case 'tool-rounds-stopped': {
          const notice = event.reason === 'limit' ? t.toolRoundLimit : t.toolRoundRepetition;
          appendInfoMessage(set, notice.replace('{n}', String(event.rounds)), sessionId, { resetLoading: false });
          return;
        }
        case 'context-compacted':
          stats.measuredSubagents = event.subagentCacheStatsByTier ?? stats.measuredSubagents;
          return;
        case 'assistant-round-start': {
          const previous = id;
          clearStreamStallRecord(previous);
          committed = undefined;
          id = createId();
          step++;
          updateSessionMessage(set, sessionId, previous, (message) => ({
            ...message, isStreaming: false, statusText: undefined,
          }), bubble(route));
          return;
        }
        case 'assistant-round-complete':
          stats.measured = event.cumulativeCacheStats ?? stats.measured;
          stats.modelMs += event.durationMs ?? 0;
          recordStreamCompletion(context(), event);
          break;
        case 'round-retry':
          stats.measured = event.cumulativeCacheStats ?? stats.measured;
          if (event.reason === 'length-continue') {
            const history = loadedSessionMessages(get(), sessionId);
            const last = history?.at(-1);
            const previous = last?.id === id ? last : history?.find((message) => message.id === id);
            if (previous) {
              const { content, reasoningContent, displayReasoningContent } = previous;
              committed = { content, reasoningContent, displayReasoningContent };
            }
          }
          break;
        case 'stream-wait':
          noteStreamWait(id, event.waitMs);
          break;
        case 'stream-restart':
        case 'request-retry':
          recordStreamRetry(context(), event);
          break;
        case 'tool-call-start':
        case 'tool-call-progress':
        case 'tool-call-end':
          stats.startedTools = true;
          if (event.type === 'tool-call-end') {
            stats.measuredSubagents = event.subagentCacheStatsByTier ?? stats.measuredSubagents;
            stats.toolMs += event.durationMs ?? 0;
          }
          break;
      }

      updateSessionMessage(set, sessionId, id, (message) => applyStreamEvent(message, event, t, committed));
      if (event.type === 'assistant-round-complete' && event.outputTruncation) {
        appendInfoMessage(set, t.outputTruncatedNotice, sessionId, { resetLoading: false });
      }
    }

    return {
      onStream, stats,
      close() {
        // 被替换的 worker 可能还有排队的事件，不能写入下一次 chat 的同一条消息。
        closed = true;
        clearStreamStallRecord(id);
      },
    };
  }

  return {
    get id() { return id; },
    get step() { return step; },
    openPass,
    start(route: TaskModelRoute) {
      id = createId();
      step = 1;
      appendStreamingAssistantMessage(set, sessionId, bubble(route));
    },
    retry(route: TaskModelRoute) {
      updateSessionMessage(set, sessionId, id, (message) => ({
        ...message, content: '', reasoningContent: '', displayReasoningContent: undefined,
        toolInvocations: undefined, modelTier: route.tier, modelName: route.model,
        isStreaming: true, statusText: t.streamingStatus,
      }));
    },
    cleanup() { cleanupStreamingAssistantMessage(set, sessionId, id); },
  };
}
