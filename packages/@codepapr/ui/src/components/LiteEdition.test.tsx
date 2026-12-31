// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { extractGraphSymbols } from '../tools/projectMapDispatch';
import { resolveProjectMapSymbolOverrides } from '../tools/workspaceProjectMapLsp';
import { languageFromPath, lspLanguageFromPath } from '../utils/editorLanguage';
import { checkLspAvailability, ensureLspServer } from '../utils/lspSupport';
import { getTranslation } from '../utils/i18n';
import { SettingsModal } from './SettingsModal';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../buildFlavor', () => ({ IS_LITE: true }));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('Lite edition', () => {
  afterEach(() => {
    vi.useRealTimers();
    invoke.mockClear();
    useAgentStore.setState(useAgentStore.getInitialState(), true);
  });

  it('preserves syntax colours and graph symbols without native analysis or the TS compiler', async () => {
    const content = 'export function greet(name: string) { return name; }';
    expect(languageFromPath('greet.ts')).toBe('typescript');
    expect(lspLanguageFromPath('greet.ts')).toBeNull();
    expect(languageFromPath('app.cs')).toBe('csharp');
    expect(lspLanguageFromPath('app.cs')).toBeNull();
    const graph = await extractGraphSymbols('greet.ts', content, 10);
    expect(graph.symbolSource).toBe('pattern');
    expect(graph.symbols).toContainEqual(expect.objectContaining({ name: 'greet', line: 1, exported: true }));
    expect(await resolveProjectMapSymbolOverrides('/ws', { 'greet.ts': { content, bytes: content.length } }, 10)).toEqual({});
    expect(await checkLspAvailability('/ws')).toEqual([]);
    expect((await ensureLspServer('/ws', 'typescript')).available).toBe(false);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('refreshes changed files without running project checks or starting language servers', async () => {
    vi.useFakeTimers();
    useAgentStore.setState({ workspacePath: '/ws', workspaceMutationVersion: 0 });
    useAgentStore.getState().noteWorkspaceMutation(['app.cs']);
    await vi.advanceTimersByTimeAsync(1500);
    expect(useAgentStore.getState().workspaceMutationVersion).toBe(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh-CN', 'zh-TW'] as const)('keeps the graph and omits language settings in %s', async lang => {
    useAgentStore.setState({
      settings: normalizeSettings({ lang }), settingsLoaded: true, _settingsPersistable: true,
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<SettingsModal initialTab="lsp" />); });
      const t = getTranslation(lang);
      expect(container.textContent).toContain(t.workspaceProjectGraphKnowledgeGraph);
      expect(container.textContent).not.toContain(t.settingsLspTab);
      expect(invoke.mock.calls.map(([name]) => name)).not.toContain('lsp_list_components');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
