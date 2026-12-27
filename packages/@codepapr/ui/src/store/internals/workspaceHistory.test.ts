import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { readWorkspaceHistory } from './workspaceHistory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const session = { id: 's', createdAt: 1, provider: 'local', model: 'm', name: 'First' };
const messages = [{ id: 'q', role: 'user', content: 'Earlier request', timestamp: 2 }];

function load(meta: Record<string, unknown>, sessions = [session],
  options: { withMessages?: boolean; legacy?: Record<string, unknown> } = {}) {
  rpc.mockImplementation(async (cmd) => {
    switch (cmd) {
      case 'load_sessions':
        return { normalized: !options.legacy, sessionsJson: JSON.stringify(sessions) };
      case 'load_all_project_meta':
        return { metaJson: JSON.stringify(Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, JSON.stringify(v)]))) };
      case 'load_session_messages':
        return { revision: 'source', messagesJson: JSON.stringify(options.withMessages ? messages : []) };
      case 'aggregate_session_runtime':
        return { runtimeJson: '{"s":3400}' };
      case 'load_project_state':
        return { stateJson: JSON.stringify({ sessions: [session], activeSessionId: 's', ...options.legacy }) };
      default:
        throw new Error('Unexpected command ' + cmd);
    }
  });
  return readWorkspaceHistory('/legacy');
}

beforeEach(() => { rpc.mockReset(); });

describe('normalized session index', () => {
  it('never resurrects a stale desktop copy when all sessions have been archived', async () => {
    const result = await load({}, []);
    expect(result.history.sessions).toHaveLength(0);
    expect(result.history.activeSessionId).toBeNull();
    expect(rpc).not.toHaveBeenCalledWith('load_project_state', expect.anything());
  });

  it('does not show a deleted selection as the current conversation', async () => {
    const retained = { primary: { totalInput: 190, calls: 3 } };
    const { history } = await load({
      active_session_id: null, conversation_stats: retained, session_conversation_stats: {},
    }, []);
    expect(history.activeSessionId).toBeNull();
    expect(history.conversationStats.primary.calls).toBe(0);
    expect(history.sessionConversationStats).toEqual({});
    const old = await load({ conversation_stats: retained }, []);
    expect(old.history.conversationStats.primary.calls).toBe(3);
  });

  it('converts cumulative token counts together with actual runtime from the message table', async () => {
    const { history } = await load({
      active_session_id: 's',
      session_cumulative_stats: { s: { totalInput: 123, totalCacheRead: 45, rounds: 7 } },
    });
    expect(history.conversationStats).toMatchObject({
      primary: { totalInput: 123, totalCacheRead: 45, calls: 7, rounds: 7 },
      fast: { calls: 0 }, runtimeMs: 3400,
    });
    expect(history.sessionConversationStats.s).toEqual(history.conversationStats);
  });

  it('keeps old totals for the selected session only and never re-adds them to per-model records', async () => {
    const legacy = { active_session_id: 's', cumulative_stats: { totalOutput: 18, rounds: 3 } };
    const first = await load(legacy);
    expect(first.history.conversationStats.primary.totalOutput).toBe(18);
    const second = await load({ ...legacy,
      session_cumulative_stats: { s: { totalOutput: 22, rounds: 5 } },
      session_conversation_stats: { s: { primary: { totalOutput: 5 }, fast: { totalOutput: 3 }, runtimeMs: 41 } },
    });
    expect(second.history.conversationStats).toMatchObject({
      primary: { totalOutput: 5 }, fast: { totalOutput: 3 }, runtimeMs: 41,
    });
  });

  it.each([
    { cumulativeStats: { totalInput: 190, rounds: 3 } },
    { conversationStats: { primary: { totalInput: 190, calls: 3 } } },
  ])('preserves the active usage when an old host returns a snapshot without a session map', async (stats) => {
    const { history } = await load({}, [], { legacy: { sessionMessages: { s: messages }, ...stats } });
    expect(history.conversationStats.primary).toMatchObject({ totalInput: 190, calls: 3 });
    expect(history.sessionConversationStats.s).toEqual(history.conversationStats);
  });

  it('uses the old session records before selected totals when a newer map has no entries', async () => {
    const meta = {
      active_session_id: 's', conversation_stats: { primary: { totalInput: 190 } },
      session_conversation_stats: {},
    };
    const first = await load(meta, [session], { withMessages: true });
    expect(first.history.conversationStats.primary.totalInput).toBe(190);
    const second = await load({ ...meta,
      session_cumulative_stats: { s: { totalInput: 45 } },
    }, [session], { withMessages: true });
    expect(second.history.conversationStats.primary.totalInput).toBe(45);
  });

  it('does not copy old totals into a cleared, explicitly zeroed or unrelated session', async () => {
    const meta = {
      active_session_id: 's', conversation_stats: { primary: { totalInput: 190 } },
      session_conversation_stats: {},
    };
    const cleared = await load(meta);
    expect(cleared.history.conversationStats.primary.totalInput).toBe(0);
    for (const records of [{ s: { primary: { totalInput: 0 } } }, { other: { primary: { totalInput: 33 } } }]) {
      const { history } = await load({ ...meta,
        session_conversation_stats: records, session_cumulative_stats: { s: { totalInput: 45 } },
      }, [session], { withMessages: true });
      expect(history.conversationStats.primary.totalInput).toBe(0);
    }
  });
});
