import type { IAgentResponse, ICacheStatistics, IChatStreamEvent } from '@codepapr/types';

export type UsageByTier = NonNullable<IAgentResponse['subagentCacheStatsByTier']>;
export type MeteredChatEvent = IChatStreamEvent & Pick<IAgentResponse, 'subagentCacheStatsByTier'>;
export const USAGE_TIERS = ['fast', 'primary', 'mentor'] as const;

/** 随现有完成事件保留一份已结算的子任务用量。只有父请求失败时才需要这份快照。 */
export function withSubagentUsage(event: IChatStreamEvent, usage?: UsageByTier): MeteredChatEvent {
  if (event.type !== 'request-usage' && event.type !== 'context-compacted'
    && !(event.type === 'tool-call-end' && event.toolName === 'task')) return event;
  if (!usage || !Object.keys(usage).length) return event;
  return { ...event, subagentCacheStatsByTier: { ...usage } };
}

export function addTierUsage(usage: UsageByTier, tier: keyof UsageByTier, stats?: ICacheStatistics) {
  if (stats) usage[tier] = accumulateCacheStats(usage[tier], stats);
  return usage;
}

export function accumulateCacheStats(
  current: ICacheStatistics | undefined,
  next: ICacheStatistics | undefined
): ICacheStatistics | undefined {
  if (!current) return next;
  if (!next) return current;

  const promptCacheHitTokens =
    typeof current.promptCacheHitTokens === 'number' ||
    typeof next.promptCacheHitTokens === 'number'
      ? (current.promptCacheHitTokens ?? 0) + (next.promptCacheHitTokens ?? 0)
      : undefined;
  const promptCacheMissTokens =
    typeof current.promptCacheMissTokens === 'number' ||
    typeof next.promptCacheMissTokens === 'number'
      ? (current.promptCacheMissTokens ?? 0) + (next.promptCacheMissTokens ?? 0)
      : undefined;

  const newInputTokens = current.newInputTokens + next.newInputTokens;
  const cacheReadTokens = current.cacheReadTokens + next.cacheReadTokens;
  const cacheCreationTokens = current.cacheCreationTokens + next.cacheCreationTokens;
  const outputTokens = current.outputTokens + next.outputTokens;
  const totalInput = newInputTokens + cacheReadTokens + cacheCreationTokens;

  return {
    newInputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    outputTokens,
    cacheHitRate: totalInput > 0 ? cacheReadTokens / totalInput : 0,
    calls: (current.calls ?? 0) + (next.calls ?? 0),
    ...(typeof promptCacheHitTokens === 'number'
      ? { promptCacheHitTokens }
      : {}),
    ...(typeof promptCacheMissTokens === 'number'
      ? { promptCacheMissTokens }
      : {}),
  };
}
