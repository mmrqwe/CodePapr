// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentStore } from '../../store/agentStore';
import { getTranslation } from '../../utils/i18n';
import { SettingsKnowledgeGraph } from './SettingsKnowledgeGraph';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const t = getTranslation('en');
const valid = JSON.stringify({ projectGraph: {
  nodes: [{ id: 'a', label: 'a.ts', path: 'src/a.ts', kind: 'file' }], edges: [], summary: { files: 1 },
} });

describe('SettingsKnowledgeGraph', () => {
  let node: HTMLDivElement;
  let root: Root;
  const open = () => node.querySelector('button')!;
  const render = () => act(async () => { root.render(<SettingsKnowledgeGraph t={t} lang="en" />); });
  const refresh = (detail: string) => window.dispatchEvent(new CustomEvent('codepapr:project-graph-ready', { detail }));

  beforeEach(() => {
    invoke.mockReset();
    useAgentStore.setState({ workspacePath: '/one' });
    node = document.createElement('div');
    document.body.appendChild(node);
    root = createRoot(node);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    node.remove();
  });

  it('disables opening with no project or an empty graph and reloads only for matching builds', async () => {
    useAgentStore.setState({ workspacePath: '' });
    await render();
    expect(invoke).not.toHaveBeenCalled();
    expect(open().disabled).toBe(true);
    invoke.mockResolvedValueOnce(null).mockResolvedValueOnce(valid);
    await act(async () => { useAgentStore.setState({ workspacePath: '/two' }); });
    expect(open().disabled).toBe(true);
    await act(async () => { refresh('/old'); });
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { refresh('/two'); });
    expect(open().disabled).toBe(false);
  });

  it('shows cache errors and allows a real retry', async () => {
    invoke.mockResolvedValueOnce('broken').mockRejectedValueOnce(new Error('IPC')).mockResolvedValueOnce(valid);
    await render();
    for (let i = 0; i < 2; i++) {
      expect(node.textContent).toContain('Could not read the graph cache');
      expect(open().disabled).toBe(true);
      const retry = node.querySelectorAll('button')[1];
      expect(retry.textContent).toContain('Refresh');
      await act(async () => retry.click());
    }
    expect(open().disabled).toBe(false);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('never re-enables the previous project after a late cache hit', async () => {
    let resolve!: (v: string) => void;
    invoke.mockReturnValueOnce(new Promise<string>((done) => { resolve = done; })).mockResolvedValueOnce(null);
    await render();
    await act(async () => { useAgentStore.setState({ workspacePath: '/new' }); });
    await act(async () => resolve(valid));
    expect(open().disabled).toBe(true);
    expect(node.textContent).toContain(t.settingsLspGraphEmpty);
  });
});
