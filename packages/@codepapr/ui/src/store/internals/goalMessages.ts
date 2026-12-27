import type { WorkerTurnResult } from '@codepapr/core';
import type { IAgentResponse, IMessage } from '@codepapr/types';
import type { WorkMode } from '../../utils/agentPrompts';
import { createId } from '../../utils/createId';
import { appendSessionMessages, mergeMessageText, updateSessionMessage } from './messageMutators';
import type { StoreSet } from './types';

/** Each iteration needs its own log anchor for crash recovery and compaction.
 *  The short feedback preview itself is for display only. */
export function beginGoalIteration(set: StoreSet, sessionId: string, mode: WorkMode, prompt: string): string {
  const id = createId();
  const timestamp = Date.now();
  appendSessionMessages(set, sessionId, [
    {
      id: createId(), role: 'assistant', workMode: mode, content: prompt.slice(0, 1000), timestamp,
      synthetic: true, carryForwardInContext: false,
    },
    { id, role: 'user', content: '[Goal iteration]', timestamp, synthetic: true, hidden: true },
  ]);
  return id;
}

export function finishGoalPass(set: StoreSet, sessionId: string, assistantId: string, response: IAgentResponse) {
  updateSessionMessage(set, sessionId, assistantId, (message) => ({
    ...message,
    content: mergeMessageText(message.content, response.content) ?? '',
    reasoningContent: mergeMessageText(message.reasoningContent, response.reasoningContent),
    isStreaming: false,
    statusText: undefined,
  }));
}

export function goalEvidence(response: IAgentResponse, messages: IMessage[]): WorkerTurnResult {
  const records: string[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      records.push(`[Tool Result] ${text.slice(0, 800)}`);
    } else if (message.role === 'assistant' && message.toolCalls?.length) {
      const calls = message.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.arguments).slice(0, 200)})`);
      records.push(`[Tool Calls] ${calls.join(', ')}`);
    }
  }
  return {
    content: response.content,
    transcript: records.join('\n'),
    outputTokens: response.cacheStats?.outputTokens ?? 0,
    question: response.question,
  };
}
