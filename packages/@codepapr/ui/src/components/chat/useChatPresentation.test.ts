import { describe, expect, it } from 'vitest';
import type { UIMessage } from '../../store/agentStore';
import { buildChatPresentation } from './useChatPresentation';

function message(id: string, options: Partial<UIMessage> = {}): UIMessage {
  return { id, role: 'assistant', timestamp: 1, workMode: 'agent', content: id, ...options };
}

function history() {
  return [
    message('user', { role: 'user' }),
    message('internal', { hidden: true }),
    message('tool'),
    message('recap', { synthetic: true, carryForwardInContext: true }),
    message('summary'),
    message('second', { role: 'user' }),
    message('plan', { workMode: 'plan' }),
    message('reply', { isStreaming: true }),
  ];
}

describe('chat presentation', () => {
  it('keeps the full visible history for speech and builds the index from rendered turns', () => {
    const data = buildChatPresentation(history());
    expect(data.visibleMessages.map((m) => m.id)).toEqual(['user', 'tool', 'summary', 'second', 'plan', 'reply']);
    expect(data.renderMessages.map((m) => m.id)).toEqual(['user', 'summary', 'second', 'plan', 'reply']);
    expect(data.roundStarts).toEqual([0, 2]);
    expect(data.foldedSummaryByMessageId.get('tool')).toBe('summary');
    expect(data.latestPlanAssistantMessageId).toBe('plan');
  });

  it('reuses completed turns on streaming updates without mutating the previous snapshot', () => {
    const first = buildChatPresentation(history());
    const next = first.source.slice();
    next[7] = { ...next[7], content: 'more', reasoningContent: 'draft' };
    const updated = buildChatPresentation(next, first);
    expect(updated).toEqual(buildChatPresentation(next));
    expect(updated.streamingMessage).toBe(next[7]);
    expect(first.renderMessages.at(-1)?.content).toBe('reply');
    expect(updated.roundStarts).toBe(first.roundStarts);
    expect(updated.processGroupsBySummaryId).toBe(first.processGroupsBySummaryId);
    expect(updated.foldedSummaryByMessageId).toBe(first.foldedSummaryByMessageId);
  });

  it.each([
    [0, { hidden: true }],
    [2, { content: 'edited' }],
    [4, { isStreaming: true }],
    [5, { role: 'assistant' }],
    [6, { workMode: 'ask' }],
    [7, { hidden: true }],
    [7, { synthetic: true, carryForwardInContext: true }],
    [7, { role: 'error' }],
    [7, { isStreaming: false }],
  ] as [number, Partial<UIMessage>][])('invalidates index on change at %i %o', (index, change) => {
    const first = buildChatPresentation(history());
    const next = first.source.slice();
    next[7] = { ...next[7], content: 'new token' };
    next[index] = { ...next[index], ...change };
    expect(buildChatPresentation(next, first)).toEqual(buildChatPresentation(next));
  });

  it('folds a completed process exactly once and clears history on reset', () => {
    const data = buildChatPresentation(history());
    const done = buildChatPresentation([...data.source.slice(0, -1), message('reply')], data);
    expect(done.streamingMessage).toBeUndefined();
    expect(done.foldedSummaryByMessageId.get('plan')).toBe('reply');
    expect(buildChatPresentation([], done)).toEqual(buildChatPresentation([]));
  });
});
