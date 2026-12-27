import type { IAgentResponse, IMessage } from '@codepapr/types';
import { buildExecutionContextSummary, collectExecutedTools } from '../../utils/agentExecution';
import type { WorkMode } from '../../utils/agentPrompts';
import { createId } from '../../utils/createId';
import type { TaskModelRoute } from '../../utils/modelRouting';
import { parseDecisionOptionCards } from '../../utils/planMode';
import { loadedSessionMessages, mergeMessageText } from './messageMutators';
import { addConversationRuntime, getSessionConversationStats } from './stats';
import type { ConversationStats, Settings, StoreSet, UIMessage } from './types';

function relatedPaths(tools: readonly { arguments: Record<string, unknown> }[] = []): string[] {
  const paths = new Set<string>();
  for (const { arguments: args } of tools) {
    const path = [args?.relativePath, args?.path, args?.filePath].find(
      (value): value is string => typeof value === 'string' && !!value,
    );
    if (path) paths.add(path);
  }
  return [...paths];
}

export type PassEvidence = { paths: string[]; summary: string };

/** Keep the evidence, not the entire tool responses, across goal iterations.
 *  An in-loop compaction or worker retry may replace the log between passes. */
export function passEvidence(messages: IMessage[], mode: WorkMode, lang: Settings['lang']): PassEvidence {
  const executedTools = collectExecutedTools(messages);
  return {
    paths: relatedPaths(executedTools),
    summary: mode === 'agent' && executedTools.length
      ? buildExecutionContextSummary({ lang, executedTools })
      : '',
  };
}

interface Completion {
  sessionId: string;
  assistantId: string;
  mode: WorkMode;
  route: TaskModelRoute;
  step: number;
  startedAt?: number;
  response: IAgentResponse;
  evidence: PassEvidence[];
  withUsage: (stats: ConversationStats) => ConversationStats;
}

/** Publish the final response, usage and any queue pause together, before
 *  subscribers see that the turn has ended and start the next message. */
export function completeTurn(set: StoreSet, {
  sessionId, assistantId, mode, route, step, startedAt, response, evidence, withUsage,
}: Completion): void {
  const timestamp = Date.now();
  const summary = evidence.map((pass) => pass.summary).filter(Boolean).join('\n\n');
  const duration = startedAt === undefined ? 0 : Math.max(0, timestamp - startedAt);
  const update = (base: ConversationStats) => addConversationRuntime(withUsage(base), duration);
  set((state) => {
    if (state.loadingSessionId && state.loadingSessionId !== sessionId) return state;
    const finish = { isLoading: false, loadingSessionId: null };
    const history = loadedSessionMessages(state, sessionId);
    if (!history || !state.sessions.some((session) => session.id === sessionId)) return finish;

    const index = history.findIndex((message) => message.id === assistantId);
    const current = history[index];
    const content = mergeMessageText(current?.content, response.content) ?? '';
    const paths = [...relatedPaths(current?.toolInvocations), ...evidence.flatMap((pass) => pass.paths)];
    const final: UIMessage = {
      ...current,
      id: assistantId,
      role: 'assistant',
      workMode: mode,
      content,
      reasoningContent: mergeMessageText(current?.reasoningContent, response.reasoningContent),
      modelTier: route.tier,
      modelName: route.model,
      agentStep: step,
      relatedFilePaths: [...new Set(paths)],
      question: response.question,
      statusText: undefined,
      isStreaming: false,
      timestamp,
    };
    const messages = history.slice();
    if (index < 0) messages.push(final);
    else messages[index] = final;
    if (summary) {
      messages.push({
        id: createId(), role: 'assistant', workMode: mode, content: summary, timestamp,
        hidden: true, synthetic: true, carryForwardInContext: true,
      });
    }

    const tasks = state.queuedMessages[sessionId];
    const pause = tasks?.length && !tasks[0].paused &&
      (response.question || (mode === 'plan' && parseDecisionOptionCards(content).questions.length));
    const active = state.activeSessionId === sessionId;
    return {
      ...finish,
      messages: active ? messages : state.messages,
      sessionMessages: { ...state.sessionMessages, [sessionId]: messages },
      queuedMessages: pause ? {
        ...state.queuedMessages,
        [sessionId]: tasks.map((task) => ({ ...task, paused: true })),
      } : state.queuedMessages,
      conversationStats: active ? update(state.conversationStats) : state.conversationStats,
      sessionConversationStats: {
        ...state.sessionConversationStats,
        [sessionId]: update(getSessionConversationStats(state.sessionConversationStats, sessionId)),
      },
    };
  });
}
