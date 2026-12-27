import { describe, expect, it } from 'vitest';
import { AppendOnlyLog } from '@codepapr/core';
import type { ICacheStatistics, IMessage } from '@codepapr/types';
import { addTierUsage, type UsageByTier } from '../utils/agentUsage';
import type { MidLoopCompactionCommit } from './agentWorkerProtocol';
import { RuntimeChatOutput } from './runtimeChatOutput';

const row = (id: string): IMessage => ({ id, role: 'assistant', content: id, timestamp: 1 });
const stats = (tokens: number): ICacheStatistics => ({
  calls: 1, newInputTokens: tokens, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0,
});

function checkpoint(id: string, retainedMessageIds: string[]): MidLoopCompactionCommit {
  return {
    checkpointMessageId: id, sourceMessageIds: ['old'], retainedMessageIds, insertIndex: 0,
    checkpointMessage: {
      id, role: 'assistant', content: id, timestamp: 1, synthetic: true,
      contextCheckpoint: {
        version: 4, summary: id, renderedContent: id, modelTier: 'local', modelName: 'local',
        sourceMessageCount: 1, sourceChars: 3, generatedAt: 1,
      },
    },
  };
}

describe('runtime chat output', () => {
  it('keeps cumulative snapshots separate from later children and the parent bill', async () => {
    const log = new AppendOnlyLog('chat');
    await log.append(row('earlier'));
    const usage: UsageByTier = {};
    const output = new RuntimeChatOutput(log, false, usage);
    const parent = stats(70);
    addTierUsage(usage, 'fast', stats(10));
    const first = output.event({ type: 'request-usage', cumulativeCacheStats: parent });
    addTierUsage(usage, 'fast', stats(20));
    const second = output.event({ type: 'tool-call-end', toolName: 'task', toolCallId: 't', success: true });
    addTierUsage(usage, 'mentor', stats(30));
    expect(first.subagentCacheStatsByTier).toEqual({ fast: stats(10) });
    expect(second.subagentCacheStatsByTier).toEqual({
      fast: expect.objectContaining({ newInputTokens: 30, calls: 2 }),
    });
    await log.append(row('reply'));
    const response = { role: 'assistant' as const, content: 'reply', cacheStats: parent };
    const result = output.result('r', response);
    expect(result).toEqual({
      type: 'result', requestId: 'r', logLength: 2, deltaMessages: [row('reply')],
      response: { role: 'assistant', content: 'reply', cacheStats: parent, subagentCacheStatsByTier: usage },
    });
    addTierUsage(usage, 'fast', stats(40));
    expect(result.response.subagentCacheStatsByTier?.fast?.newInputTokens).toBe(30);
    expect(response).not.toHaveProperty('subagentCacheStatsByTier');
  });

  it('archives the raw turn plus accepted checkpoints while returning only the final active log', async () => {
    const log = new AppendOnlyLog('named');
    await log.append(row('old'));
    const output = new RuntimeChatOutput(log, true, {});
    const early = checkpoint('early', ['middle', 'unused']);
    await log.append(row('middle'));
    output.committed(early);
    log.replaceMessages([row('early'), row('middle')]);
    await log.append(row('recent'));
    output.committed(checkpoint('latest', []));
    log.replaceMessages([row('latest')]);
    await log.append(row('reply'));
    const result = output.result('r', { role: 'assistant', content: 'reply' });
    expect(result.compacted).toBe(true);
    expect(result.fullMessages).toEqual([row('latest'), row('reply')]);
    expect(result.archiveMessages?.map(message => message.id))
      .toEqual(['middle', 'recent', 'reply', 'early', 'latest']);
    expect(result.archiveMessages?.[3]).toMatchObject({
      contextCheckpoint: { retainedTailStartMessageId: 'middle' },
    });
    expect(result.archiveMessages?.[4]).not.toHaveProperty('contextCheckpoint.retainedTailStartMessageId');
    expect(early.checkpointMessage.contextCheckpoint?.retainedTailStartMessageId).toBeUndefined();
    expect(result.response.subagentCacheStatsByTier).toBeUndefined();
  });

  it('returns a full replacement after a compaction event without enabling archive capture', () => {
    const log = new AppendOnlyLog('desktop');
    const output = new RuntimeChatOutput(log, undefined, {});
    output.event({ type: 'context-compacted', round: 1 });
    output.committed(checkpoint('summary', []));
    log.replaceMessages([row('summary')]);
    const result = output.result('r', { role: 'assistant', content: 'reply' });
    expect(result.compacted).toBe(true);
    expect(result.fullMessages).toEqual([row('summary')]);
    expect(result.archiveMessages).toBeUndefined();
  });
});
