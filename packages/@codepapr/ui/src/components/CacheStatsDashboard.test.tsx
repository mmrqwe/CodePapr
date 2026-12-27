// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useAgentStore } from '../store/agentStore';
import { createEmptyConversationStats } from '../store/internals/defaults';
import { CacheStatsDashboard } from './CacheStatsDashboard';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('keeps historical mentor usage visible in the correct scope after the profile is disabled', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const previous = useAgentStore.getState();
  const used = createEmptyConversationStats();
  used.mentor.calls = 2;
  used.mentor.totalOutput = 812;
  useAgentStore.setState({
    settings: { ...previous.settings, mentorEnabled: false, mentorModel: 'other-model' },
    conversationStats: createEmptyConversationStats(),
    sessionConversationStats: { archived: used },
  });
  try {
    await act(async () => root.render(<CacheStatsDashboard lang="en" collapsible={false} />));
    expect(container.textContent).not.toContain('Mentor Model');
    const project = [...container.querySelectorAll('button')].find(b => b.textContent === 'Entire Project');
    await act(async () => project?.click());
    expect(container.textContent).toContain('Mentor Model');
    expect(container.textContent).toContain('812');
    expect(container.textContent).not.toContain('other-model');
  } finally {
    await act(async () => root.unmount());
    useAgentStore.setState(previous);
  }
});
