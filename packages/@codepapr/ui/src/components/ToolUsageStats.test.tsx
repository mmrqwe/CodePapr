// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { invoke } from '@tauri-apps/api/core';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { aggregateToolUsage, ToolUsageStats } from './ToolUsageStats';
import { useAgentStore } from '../store/agentStore';
import type { UIMessage } from '../store/internals/types';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

function msg(toolInvocations: { name: string; status: 'success' | 'error' | 'running' }[]): UIMessage {
  return {
    id: `m-${Math.random()}`,
    role: 'assistant',
    content: '',
    timestamp: 1,
    toolInvocations: toolInvocations.map((ti, i) => ({
      id: `t-${i}`,
      name: ti.name,
      arguments: {},
      status: ti.status,
    })),
  } as UIMessage;
}

describe('aggregateToolUsage', () => {
  it('reloads on project refresh and labels partial counts after a failed query', async () => {
    const previous = useAgentStore.getState();
    useAgentStore.setState({
      workspacePath: '/a',
      sessionMessages: { a: [msg([{ name: 'local-only', status: 'success' }])] },
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = (workspacePath: string, refreshKey: number) => act(async () =>
      root.render(<ToolUsageStats lang="en" workspacePath={workspacePath} refreshKey={refreshKey} />));
    const fixture = (name: string) => ({ usageJson: JSON.stringify([{ name, count: 1, success: 1, error: 0 }]) });
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockReset()
      .mockResolvedValueOnce(fixture('database'))
      .mockRejectedValueOnce(new Error('busy'))
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce(fixture('second-workspace'));
    try {
      await render('/a', 1);
      expect(container.textContent).toContain('database');
      await render('/a', 2);
      expect(container.textContent).toContain('local-only');
      expect(container.textContent).toMatch(/loaded sessions/i);
      expect(container.textContent).not.toContain('all sessions');
      await render('/a', 3);
      await render('/b', 4);
      expect(invoke).toHaveBeenLastCalledWith('aggregate_tool_usage', { workspacePath: '/b' });
      await act(async () => resolve(fixture('old-workspace')));
      expect(container.textContent).toContain('second-workspace');
      expect(container.textContent).not.toMatch(/old-workspace|local-only|loaded sessions/i);
    } finally {
      await act(async () => root.unmount());
      useAgentStore.setState(previous);
    }
  });

  it('returns empty for no sessions/messages', () => {
    expect(aggregateToolUsage({})).toEqual([]);
    expect(aggregateToolUsage({ s1: [] })).toEqual([]);
  });

  it('counts calls per tool with success/error split, sorted by count desc', () => {
    const sessions: Record<string, UIMessage[]> = {
      s1: [
        msg([{ name: 'read', status: 'success' }, { name: 'read', status: 'success' }]),
        msg([{ name: 'write', status: 'error' }]),
      ],
      s2: [msg([{ name: 'read', status: 'success' }])],
    };
    const usage = aggregateToolUsage(sessions);
    expect(usage).toHaveLength(2);
    expect(usage[0]).toEqual({ name: 'read', count: 3, success: 3, error: 0 });
    expect(usage[1]).toEqual({ name: 'write', count: 1, success: 0, error: 1 });
  });
});
