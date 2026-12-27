import { describe, expect, it } from 'vitest';
import {
  appendErrorMessage,
  appendInfoMessage,
  appendSessionMessages,
  applyToolStreamEvent,
  cleanupStreamingAssistantMessage,
  finalizeCancelledToolInvocations,
  updateSessionMessage,
} from './messageMutators';
import type { AgentState, StoreSet, UIMessage } from './types';

function baseMessage(): UIMessage {
  return { id: 'm1', role: 'assistant', content: '', timestamp: 1 };
}

describe('applyToolStreamEvent subagentToolInvocations', () => {
  it('persists subagentToolInvocations from a tool-call-end event', () => {
    const subagentToolInvocations = [
      { id: 's1', name: 'graph', arguments: { action: 'full' }, status: 'success' as const, output: 'graph-out' },
      { id: 's2', name: 'read', arguments: { relativePath: 'a.ts' }, status: 'error' as const, error: 'boom' },
    ];
    const next = applyToolStreamEvent(baseMessage(), {
      type: 'tool-call-end',
      toolCallId: 'c1',
      toolName: 'task',
      success: true,
      output: '{"agent":"explore"}',
      subagentToolInvocations,
    });
    expect(next.toolInvocations).toHaveLength(1);
    expect(next.toolInvocations?.[0]?.name).toBe('task');
    expect(next.toolInvocations?.[0]?.status).toBe('success');
    expect(next.toolInvocations?.[0]?.subagentToolInvocations).toEqual(subagentToolInvocations);
  });

  it('attaches invocations to the matching running invocation from tool-call-start', () => {
    const started = applyToolStreamEvent(baseMessage(), {
      type: 'tool-call-start',
      toolCallId: 'c1',
      toolName: 'task',
      arguments: { agent: 'explore', prompt: 'p' },
    });
    const ended = applyToolStreamEvent(started, {
      type: 'tool-call-end',
      toolCallId: 'c1',
      toolName: 'task',
      success: true,
      output: '{}',
      subagentToolInvocations: [
        { id: 's1', name: 'lsp', arguments: {}, status: 'success' as const },
      ],
    });
    expect(ended.toolInvocations).toHaveLength(1);
    expect(ended.toolInvocations?.[0]?.arguments).toEqual({ agent: 'explore', prompt: 'p' });
    expect(ended.toolInvocations?.[0]?.subagentToolInvocations?.[0]?.name).toBe('lsp');
  });

  it('leaves subagentToolInvocations undefined when the event has none', () => {
    const next = applyToolStreamEvent(baseMessage(), {
      type: 'tool-call-end',
      toolCallId: 'c2',
      toolName: 'read',
      success: true,
      output: 'ok',
    });
    expect(next.toolInvocations?.[0]?.subagentToolInvocations).toBeUndefined();
  });

  it('creates a running invocation from tool-call-progress when start was missed', () => {
    const next = applyToolStreamEvent(baseMessage(), {
      type: 'tool-call-progress',
      toolCallId: 'call_render',
      toolName: 'app_render',
      arguments: { appId: 'learning-health-report' },
      statusText: '正在生成参数',
    });
    expect(next.toolInvocations).toEqual([
      {
        id: 'call_render',
        name: 'app_render',
        arguments: { appId: 'learning-health-report' },
        status: 'running',
        statusText: '正在生成参数',
        output: undefined,
      },
    ]);
  });
});

function message(id: string, overrides: Partial<UIMessage> = {}): UIMessage {
  return { id, role: 'assistant', content: '', timestamp: 1, ...overrides };
}

function createHarness(initial: Pick<AgentState, 'activeSessionId' | 'messages' | 'sessionMessages' | 'sessions'>) {
  let state = { ...initial };
  const set: StoreSet = (partial) => {
    const patch = typeof partial === 'function' ? partial(state as AgentState) : partial;
    state = { ...state, ...patch };
  };
  return {
    set,
    get: () => state,
  };
}

const liveSessions = (ids: string[]) => ids.map((id) => ({ id })) as AgentState['sessions'];

describe('late events for a session no longer cached', () => {
  it('never copies another session’s visible rows and never ends its turn', () => {
    const visible = [message('v', { content: 'different history', isStreaming: true })];
    const harness = createHarness({
      activeSessionId: 'current', sessions: liveSessions(['evicted', 'current']),
      messages: visible, sessionMessages: { current: visible },
    });
    harness.set({ loadingSessionId: 'current', isLoading: true });
    const { set } = harness;
    for (const mutator of [
      () => appendInfoMessage(set, 'done', 'evicted'),
      () => appendErrorMessage(set, 'failed', 'evicted'),
      () => appendSessionMessages(set, 'evicted', [message('new')]),
      () => cleanupStreamingAssistantMessage(set, 'evicted', 'v'),
      () => updateSessionMessage(set, 'evicted', 'v', () => message('changed')),
      () => appendErrorMessage(set, 'late failure', 'deleted'),
    ]) {
      mutator();
      expect(harness.get()).toMatchObject({
        messages: visible, sessionMessages: { current: visible }, isLoading: true, loadingSessionId: 'current',
      });
      expect(harness.get().sessionMessages.evicted).toBeUndefined();
    }
  });
});

describe('finalizeCancelledToolInvocations（N10）', () => {
  it('把 running 的工具调用标记为 cancelled 并清空 statusText', () => {
    const next = finalizeCancelledToolInvocations(
      message('m1', {
        isStreaming: true,
        statusText: '执行中',
        toolInvocations: [
          { id: 'c1', name: 'bash', arguments: {}, status: 'running', statusText: '运行中' },
          { id: 'c2', name: 'read', arguments: {}, status: 'success' },
        ],
      })
    );
    expect(next.toolInvocations?.[0]?.status).toBe('cancelled');
    expect(next.toolInvocations?.[0]?.statusText).toBeUndefined();
    expect(next.toolInvocations?.[1]?.status).toBe('success');
    expect(next.statusText).toBeUndefined();
  });

  it('无 running 调用时原样返回同一消息', () => {
    const original = message('m1', {
      toolInvocations: [{ id: 'c1', name: 'read', arguments: {}, status: 'error' }],
    });
    expect(finalizeCancelledToolInvocations(original)).toBe(original);
  });

  it('cleanupStreamingAssistantMessage 保留含工具调用的消息并标记已取消', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible']),
      messages: [
        message('v1', {
          isStreaming: true,
          toolInvocations: [
            { id: 'c1', name: 'bash', arguments: {}, status: 'running' },
          ],
        }),
      ],
      sessionMessages: {
        visible: [
          message('v1', {
            isStreaming: true,
            toolInvocations: [
              { id: 'c1', name: 'bash', arguments: {}, status: 'running' },
            ],
          }),
        ],
      },
    });

    cleanupStreamingAssistantMessage(harness.set, 'visible', 'v1');

    const kept = harness.get().sessionMessages['visible']?.[0];
    expect(kept).toBeDefined();
    expect(kept?.isStreaming).toBe(false);
    expect(kept?.toolInvocations?.[0]?.status).toBe('cancelled');
  });
});

describe('appendInfoMessage 目标会话（N22）', () => {
  it('指定目标会话时写入该会话，不影响当前查看会话的镜像', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible', 'background']),
      messages: [message('v1', { content: 'visible' })],
      sessionMessages: {
        visible: [message('v1', { content: 'visible' })],
        background: [message('b1', { content: 'old' })],
      },
    });

    appendInfoMessage(harness.set, '压缩完成', 'background');

    const state = harness.get();
    expect(
      state.sessionMessages['background']?.some((m) => m.content === '压缩完成')
    ).toBe(true);
    expect(state.messages.map((m) => m.id)).toEqual(['v1']);
  });

  it('目标会话已被删除时不写入（防孤儿复活）', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible']),
      messages: [message('v1', { content: 'visible' })],
      sessionMessages: { visible: [message('v1', { content: 'visible' })] },
    });

    appendInfoMessage(harness.set, '迟到提示', 'deleted-session');

    const state = harness.get();
    expect(state.sessionMessages['deleted-session']).toBeUndefined();
  });
});

describe('session-scoped message mutators', () => {
  it('preserves intervening notices and previous snapshots when closing and advancing a round', () => {
    const history = [message('a', { content: 'first' }), message('notice', { synthetic: true })];
    const harness = createHarness({
      activeSessionId: 'visible', sessions: liveSessions(['visible']),
      messages: history, sessionMessages: { visible: history },
    });
    const next = message('next', { isStreaming: true });
    updateSessionMessage(harness.set, 'visible', 'a', m => ({ ...m, content: 'done' }), next);
    const updated = harness.get().messages;
    expect(history[0].content).toBe('first');
    expect(updated.map(m => m.id)).toEqual(['a', 'notice', 'next']);
    expect(updated[0].content).toBe('done');
    expect(updated[1]).toBe(history[1]);
    expect(updated[2]).toBe(next);

    updateSessionMessage(harness.set, 'visible', 'next', m => m);
    updateSessionMessage(harness.set, 'visible', 'missing', m => m, message('orphan'));
    expect(harness.get().messages).toBe(updated);
  });

  it('updateSessionMessage updates the flat mirror only for the active session', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible', 'background']),
      messages: [message('v1', { content: 'visible' })],
      sessionMessages: {
        visible: [message('v1', { content: 'visible' })],
        background: [message('b1', { content: 'old', isStreaming: true })],
      },
    });

    updateSessionMessage(harness.set, 'background', 'b1', (m) => ({ ...m, content: 'new' }));

    const state = harness.get();
    expect(state.sessionMessages['background']?.[0]?.content).toBe('new');
    expect(state.messages).toEqual([message('v1', { content: 'visible' })]);
  });

  it('updateSessionMessage keeps the mirror in sync for the active session', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible']),
      messages: [message('v1', { content: 'visible' })],
      sessionMessages: { visible: [message('v1', { content: 'visible' })] },
    });

    updateSessionMessage(harness.set, 'visible', 'v1', (m) => ({ ...m, content: 'changed' }));

    const state = harness.get();
    expect(state.messages[0]?.content).toBe('changed');
    expect(state.sessionMessages['visible']?.[0]?.content).toBe('changed');
  });

  it('updateSessionMessage ignores sessions that are no longer in the live list', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible']),
      messages: [message('v1', { content: 'visible' })],
      sessionMessages: { visible: [message('v1', { content: 'visible' })] },
    });

    updateSessionMessage(harness.set, 'stale-project-session', 'v1', (m) => ({
      ...m,
      content: 'leaked',
    }));

    const state = harness.get();
    expect(state.messages[0]?.content).toBe('visible');
    expect(state.sessionMessages['visible']?.[0]?.content).toBe('visible');
    expect(state.sessionMessages['stale-project-session']).toBeUndefined();
  });

  it('appendSessionMessages does not leak background session messages into the mirror', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible', 'background']),
      messages: [message('v1')],
      sessionMessages: { visible: [message('v1')], background: [message('b1')] },
    });

    appendSessionMessages(harness.set, 'background', [message('b2')]);

    const state = harness.get();
    expect(state.sessionMessages['background']?.map((m) => m.id)).toEqual(['b1', 'b2']);
    expect(state.messages.map((m) => m.id)).toEqual(['v1']);
  });

  it('cleanupStreamingAssistantMessage finalizes background session without touching the mirror', () => {
    const harness = createHarness({
      activeSessionId: 'visible',
      sessions: liveSessions(['visible', 'background']),
      messages: [message('v1')],
      sessionMessages: {
        visible: [message('v1')],
        background: [message('b1', { isStreaming: true, content: 'partial' })],
      },
    });

    cleanupStreamingAssistantMessage(harness.set, 'background', 'b1');

    const state = harness.get();
    expect(state.sessionMessages['background']?.[0]?.isStreaming).toBe(false);
    expect(state.messages.map((m) => m.id)).toEqual(['v1']);
  });

  // 回归 #4：会话删除后不得再被 appendErrorMessage/appendSessionMessages
  // 复活——否则孤儿条目会被项目快照持久化。
  it('appendErrorMessage does not resurrect a deleted session', () => {
    const harness = createHarness({
      activeSessionId: 'alive',
      sessions: liveSessions(['alive']),
      messages: [message('v1')],
      sessionMessages: { alive: [message('v1')] },
    });

    appendErrorMessage(harness.set, 'boom', 'deleted-session');

    const state = harness.get();
    expect(state.sessionMessages['deleted-session']).toBeUndefined();
    // 也不得污染活跃会话的消息
    expect(state.sessionMessages['alive']?.map((m) => m.id)).toEqual(['v1']);
  });

  it('appendErrorMessage still works for a live session', () => {
    const harness = createHarness({
      activeSessionId: 'alive',
      sessions: liveSessions(['alive']),
      messages: [message('v1')],
      sessionMessages: { alive: [message('v1')] },
    });

    appendErrorMessage(harness.set, 'boom', 'alive');

    const state = harness.get();
    expect(state.sessionMessages['alive']).toHaveLength(2);
    expect(state.sessionMessages['alive']?.[1]).toMatchObject({ role: 'error', content: 'boom' });
  });

  it('appendSessionMessages does not resurrect a deleted session', () => {
    const harness = createHarness({
      activeSessionId: 'alive',
      sessions: liveSessions(['alive']),
      messages: [message('v1')],
      sessionMessages: { alive: [message('v1')] },
    });

    appendSessionMessages(harness.set, 'deleted-session', [message('zombie')]);

    const state = harness.get();
    expect(state.sessionMessages['deleted-session']).toBeUndefined();
  });
});
