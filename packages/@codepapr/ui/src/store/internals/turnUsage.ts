import type { IAgentResponse, ICacheStatistics } from '@codepapr/types';
import { type UsageByTier, USAGE_TIERS } from '../../utils/agentUsage';
import type { PassStats } from './assistantStream';
import { saveCurrentProjectState } from './projectSnapshot';
import {
  addConversationRuntime, addConversationStats, addTierRuntimeMs, getSessionConversationStats, type ModelTier,
} from './stats';
import type { ConversationStats, StoreGet, StoreSet } from './types';

interface Usage {
  model?: ICacheStatistics;
  subagents: UsageByTier;
  modelMs: number;
  toolMs: number;
}

// Both events and final responses can contain cumulative counts for a pass.
// Prefer the response, filling only missing counters from the last event.
function measured(stats: PassStats, response?: IAgentResponse): Usage {
  const subagents: UsageByTier = {};
  for (const tier of USAGE_TIERS) {
    const usage = response?.subagentCacheStatsByTier?.[tier] ?? stats.measuredSubagents?.[tier];
    if (usage) subagents[tier] = usage;
  }
  return {
    model: response?.cacheStats ?? stats.measured,
    subagents, modelMs: stats.modelMs, toolMs: stats.toolMs,
  };
}

function applyUsage(base: ConversationStats, tier: ModelTier, usage: Usage, incrementRounds: boolean) {
  let next = usage.model ? addConversationStats(base, tier, usage.model, { incrementRounds }) : base;
  for (const key of USAGE_TIERS) {
    const stats = usage.subagents[key];
    if (stats) next = addConversationStats(next, key, stats);
  }
  next = addTierRuntimeMs(next, tier, 'model', usage.modelMs);
  return addTierRuntimeMs(next, tier, 'tool', usage.toolMs);
}

export function createTurnUsage(set: StoreSet, get: StoreGet, ownsWorkspace: () => boolean) {
  let reply: Usage | undefined;
  let measuredGoal = false;

  function update(sessionId: string, change: (stats: ConversationStats) => ConversationStats) {
    if (!ownsWorkspace()) return;
    const current = get();
    const archived = current.archivedSessions.some(session => session.id === sessionId);
    if (!archived && !current.sessions.some(session => session.id === sessionId)) return;
    const base = getSessionConversationStats(current.sessionConversationStats, sessionId);
    const next = change(base);
    if (next === base) return;
    set({
      ...(current.activeSessionId === sessionId && { conversationStats: next }),
      sessionConversationStats: { ...current.sessionConversationStats, [sessionId]: next },
    });
    // The archive action may finish before cancellation reports its counters.
    if (archived && ownsWorkspace()) void saveCurrentProjectState(get());
  }

  return {
    auxiliary(sessionId: string, tier: ModelTier, usage: ICacheStatistics) {
      update(sessionId, stats => addConversationStats(stats, tier, usage));
    },
    failed(sessionId: string, tier: ModelTier, stats: PassStats, response?: IAgentResponse) {
      const usage = measured(stats, response);
      update(sessionId, base => applyUsage(base, tier, usage, false));
    },
    record(stats: PassStats, response: IAgentResponse, goal?: { sessionId: string; tier: ModelTier }) {
      const pass = measured(stats, response);
      if (!goal) {
        reply = pass;
        return;
      }
      // A goal can wait minutes for verification. Quit snapshots must already
      // include completed steps, but the whole loop counts as one user turn.
      measuredGoal ||= !!pass.model;
      update(goal.sessionId, base => applyUsage(base, goal.tier, pass, false));
    },
    complete(base: ConversationStats, tier: ModelTier) {
      if (reply) return applyUsage(base, tier, reply, true);
      if (!measuredGoal) return base;
      return { ...base, [tier]: { ...base[tier], rounds: base[tier].rounds + 1 } };
    },
    interrupt(sessionId: string | null, startedAt?: number) {
      if (sessionId && startedAt !== undefined) {
        update(sessionId, stats => addConversationRuntime(stats, Date.now() - startedAt));
      }
    },
  };
}
