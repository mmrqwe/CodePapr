// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, openMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_command?: string): Promise<unknown> => undefined),
  openMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: openMock,
}));

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { ProjectSaveBaseline } from '../store/internals/projectSaveBaseline';
import { saveCurrentProjectState } from '../store/internals/projectSnapshot';
import { waitForPendingProjectStateSave } from '../utils/projectStorage';
import { useToastStore } from '../store/toastStore';
import { ProjectSwitcherModal } from './ProjectSwitcherModal';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('ProjectSwitcherModal', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    invokeMock.mockImplementation(async () => undefined);
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        recentWorkspaces: [
          { path: '/proj/a', name: 'a', lastOpenedAt: 200, pinned: false },
          { path: '/proj/b', name: 'b', lastOpenedAt: 100, pinned: false },
        ],
      }),
      workspacePath: '/proj/a',
      _saveBaseline: new ProjectSaveBaseline(),
      settingsLoaded: true,
      _settingsPersistable: true,
      _sessionInputState: {},
      queuedMessages: {},
      isLoading: false,
    }));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderModal(): void {
    act(() => {
      root.render(<ProjectSwitcherModal onClose={() => undefined} />);
    });
  }

  function clickButtonByTitle(title: string): void {
    const button = Array.from(container.querySelectorAll('button')).find(
      (el) => el.title === title,
    );
    if (!button) throw new Error(`Button with title "${title}" not found`);
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  it('keeps keyboard focus on the next entry after removal and restores the opener on Escape', async () => {
    const close = vi.fn();
    const opener = document.body.appendChild(document.createElement('button'));
    opener.focus();
    const escape = (isComposing = false) => act(async () => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing }));
    });
    try {
      await act(async () => root.render(<ProjectSwitcherModal onClose={close} />));
      const dialog = container.querySelector('[role="dialog"]');
      expect(dialog?.getAttribute('aria-modal')).toBe('true');
      const entry = (path: string) => [...container.querySelectorAll('button')].find(item => item.textContent?.includes(path));
      expect(document.activeElement).toBe(entry('/proj/a'));
      const remove = container.querySelector<HTMLButtonElement>('button[title="从列表中移除"]')!;
      remove.focus();
      await act(async () => remove.click());
      expect(document.activeElement).toBe(entry('/proj/b'));
      await escape(true);
      expect(close).not.toHaveBeenCalled();
      await escape();
      expect(close).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('distinguishes cancelling the folder picker from a real native error', async () => {
    useToastStore.getState().clearToasts();
    renderModal();
    const choose = [...container.querySelectorAll('button')].find(button => button.textContent === '打开其他文件夹')!;
    openMock.mockResolvedValueOnce(null);
    await act(async () => choose.click());
    expect(useToastStore.getState().toasts).toHaveLength(0);
    openMock.mockRejectedValueOnce(new Error('Picker not available'));
    await act(async () => choose.click());
    expect(useToastStore.getState().toasts.at(-1)?.message).toContain('Picker not available');
    expect(useAgentStore.getState().workspacePath).toBe('/proj/a');
  });

  it('waits for a pending turn mirror before applying only the latest project selection', async () => {
    let release!: () => void;
    const mirror = new Promise<void>(resolve => { release = resolve; });
    invokeMock.mockImplementation(async cmd => {
      if (cmd === 'save_message_batch') return { revision: 'saved' };
      if (cmd === 'save_project_state') await mirror;
      return null;
    });
    useAgentStore.setState(({ settings }) => ({ settings: {
      ...settings, recentWorkspaces: [...settings.recentWorkspaces, { path: '/proj/c', name: 'c', lastOpenedAt: 50, pinned: false }],
    } }));
    const openWorkspace = vi.spyOn(useAgentStore.getState(), 'openWorkspace').mockResolvedValue(undefined);
    const saving = saveCurrentProjectState({
      ...useAgentStore.getState(), activeSessionId: 's',
      sessions: [{ id: 's', name: 'chat', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
      sessionMessages: { s: [{ id: 'u', role: 'user', content: 'review', timestamp: 1 }] },
    }, { turnStartSessionId: 's' });
    try {
      const ready = vi.fn();
      void waitForPendingProjectStateSave('/proj/a', 'turn').then(ready);
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      renderModal();
      for (const path of ['/proj/b', '/proj/c']) {
        await act(async () => container.querySelector<HTMLButtonElement>(`[data-project-path="${path}"]`)!.click());
      }
      expect(openWorkspace).not.toHaveBeenCalled();
      await act(async () => { release(); await saving; });
      expect(openWorkspace).toHaveBeenCalledExactlyOnceWith('/proj/c', expect.anything());
    } finally {
      release();
      await saving;
      openWorkspace.mockRestore();
    }
  });

  it('waits for a metadata-only save and warns when it fails during a project switch', async () => {
    let fail!: () => void;
    const flight = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('busy')); });
    invokeMock.mockReturnValueOnce(flight);
    const openWorkspace = vi.spyOn(useAgentStore.getState(), 'openWorkspace').mockResolvedValue(undefined);
    const saving = saveCurrentProjectState({
      ...useAgentStore.getState(), activeSessionId: null, sessions: [], sessionMessages: {},
    });
    try {
      renderModal();
      await act(async () => container.querySelector<HTMLButtonElement>('[data-project-path="/proj/b"]')!.click());
      const confirm = () => container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]');
      expect(openWorkspace).not.toHaveBeenCalled();
      expect(confirm()).toBeNull();
      await act(async () => { fail(); await saving; });
      expect(confirm()?.closest('[role="dialog"]')?.textContent).toContain('保存失败');
      expect(openWorkspace).not.toHaveBeenCalled();
      await act(async () => confirm()!.click());
      expect(openWorkspace).toHaveBeenCalledExactlyOnceWith('/proj/b', expect.anything());
    } finally {
      fail();
      await saving;
      openWorkspace.mockRestore();
    }
  });

  it('asks before abandoning a background session draft, but switching to the same workspace is harmless', async () => {
    const draft = { mode: 'agent' as const, draft: '', files: [], images: [] };
    useAgentStore.setState({ _sessionInputState: {
      other: { ...draft, unsent: [{ ...draft, draft: 'unsubmitted edit' }] },
    } });
    const openWorkspace = vi.spyOn(useAgentStore.getState(), 'openWorkspace').mockResolvedValue(undefined);
    try {
      renderModal();
      const select = (project: string) => container.querySelector<HTMLButtonElement>(`[data-project-path="/proj/${project}"]`)!;
      const confirm = () => container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]');
      await act(async () => select('b').click());
      expect(confirm()?.closest('[role="dialog"]')?.textContent).toContain('草稿');
      expect(openWorkspace).not.toHaveBeenCalled();
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(confirm()).toBeNull();
      expect(useAgentStore.getState()._sessionInputState.other.unsent?.[0]?.draft).toBe('unsubmitted edit');
      await act(async () => select('a').click());
      expect(confirm()).toBeNull();
      expect(openWorkspace).toHaveBeenCalledExactlyOnceWith('/proj/a', expect.anything());
    } finally {
      openWorkspace.mockRestore();
    }
  });

  it.each([true, false, 'unavailable'])('protects drafts on a case-only selection when the host answers %s', async answer => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const workspacePath = 'C:\\项目 A\\Source';
    const alias = 'c:/项目 A/source/';
    useAgentStore.setState({
      workspacePath,
      settings: normalizeSettings({ recentWorkspaces: [
        { path: alias, name: 'source', lastOpenedAt: 1, pinned: false },
      ] }),
      _sessionInputState: { other: { mode: 'agent', draft: 'keep', files: [], images: [] } },
    });
    const openWorkspace = vi.spyOn(useAgentStore.getState(), 'openWorkspace').mockResolvedValue(undefined);
    try {
      renderModal();
      expect(invokeMock).not.toHaveBeenCalled();
      if (answer === 'unavailable') invokeMock.mockRejectedValueOnce(new Error('older host'));
      else invokeMock.mockResolvedValueOnce(answer);
      const row = container.querySelector<HTMLButtonElement>('[data-project-path]')!;
      expect(row.hasAttribute('aria-current')).toBe(false);
      await act(async () => row.click());
      expect(invokeMock).toHaveBeenCalledExactlyOnceWith('same_workspace_paths', { left: workspacePath, right: alias });
      const confirm = container.querySelector('[data-action="confirm-delete"]');
      if (answer === true) {
        expect(confirm).toBeNull();
        expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(workspacePath, expect.anything());
      } else {
        expect(confirm?.closest('[role="dialog"]')?.textContent).toContain('草稿');
        expect(openWorkspace).not.toHaveBeenCalled();
      }
      expect(useAgentStore.getState()._sessionInputState.other?.draft).toBe('keep');
    } finally {
      openWorkspace.mockRestore();
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('closes the workspace only after approving loss of a paused queue', async () => {
    useAgentStore.setState({ queuedMessages: { other: [{
      id: 'q1', sessionId: 'other', mode: 'agent', paused: true, taskText: 'queued', displayText: 'queued', createdAt: 1,
    }] } });
    renderModal();
    const close = [...container.querySelectorAll('button')].find(button => button.textContent === '关闭当前项目')!;
    await act(async () => close.click());
    expect(useAgentStore.getState().workspacePath).toBe('/proj/a');
    const confirm = container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]');
    expect(confirm?.closest('[role="dialog"]')?.textContent).toContain('排队');
    await act(async () => confirm!.click());
    expect(useAgentStore.getState().workspacePath).toBe('');
    expect(useAgentStore.getState().queuedMessages).toEqual({});
  });

  it('only opens one folder picker and ignores a selection arriving after dismissal', async () => {
    let finish!: (path: string) => void;
    openMock.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const openWorkspace = vi.spyOn(useAgentStore.getState(), 'openWorkspace').mockResolvedValue(undefined);
    try {
      renderModal();
      const choose = [...container.querySelectorAll('button')].find(button => button.textContent === '打开其他文件夹')!;
      await act(async () => { choose.click(); choose.click(); });
      await act(async () => root.render(null));
      await act(async () => finish('/proj/late'));
      expect(openMock).toHaveBeenCalledOnce();
      expect(openWorkspace).not.toHaveBeenCalled();
    } finally {
      openWorkspace.mockRestore();
    }
  });

  it('persists the pinned list to the backend before updating the store', async () => {
    renderModal();
    clickButtonByTitle('置顶');

    await act(async () => {
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith('set_recent_workspaces', {
      change: { kind: 'pin', path: '/proj/a', pinned: true },
      workspacesJson: JSON.stringify([
        { path: '/proj/a', name: 'a', lastOpenedAt: 200, pinned: true },
        { path: '/proj/b', name: 'b', lastOpenedAt: 100, pinned: false },
      ]),
    });
    expect(
      useAgentStore.getState().settings.recentWorkspaces.find((e) => e.path === '/proj/a')?.pinned,
    ).toBe(true);
  });

  it('persists the list without the removed project before updating the store', async () => {
    renderModal();
    clickButtonByTitle('从列表中移除');

    await act(async () => {
      await Promise.resolve();
    });

    expect(invokeMock).toHaveBeenCalledWith('set_recent_workspaces', {
      change: { kind: 'remove', path: '/proj/a' },
      workspacesJson: JSON.stringify([
        { path: '/proj/b', name: 'b', lastOpenedAt: 100, pinned: false },
      ]),
    });
    expect(
      useAgentStore.getState().settings.recentWorkspaces.map((e) => e.path),
    ).toEqual(['/proj/b']);
  });

  it('applies only the committed recent projects even if other settings change during the write', async () => {
    let finish!: (result: unknown) => void;
    invokeMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    renderModal();
    clickButtonByTitle('从列表中移除');
    await act(async () => { await Promise.resolve(); });
    act(() => useAgentStore.setState(s => ({ settings: { ...s.settings, lang: 'en' } })));
    const recentWorkspaces = [{ path: '/proj/new', name: 'new', lastOpenedAt: 400, pinned: true }];
    await act(async () => { finish({ settingsJson: JSON.stringify({ recentWorkspaces, lang: 'zh-CN' }) }); });
    expect(useAgentStore.getState().settings.lang).toBe('en');
    expect(useAgentStore.getState().settings.recentWorkspaces).toEqual(recentWorkspaces);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('retains the entry and reports a failed removal without a full settings save', async () => {
    invokeMock.mockRejectedValueOnce(new Error('fixture busy'));
    renderModal();
    clickButtonByTitle('从列表中移除');
    await act(async () => { await Promise.resolve(); });
    expect(useAgentStore.getState().settings.recentWorkspaces).toHaveLength(2);
    expect(useToastStore.getState().toasts.some(t => t.message.includes('fixture busy'))).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('keeps editing covered until the new workspace is ready, or Escape cancels the request', async () => {
    const close = vi.fn();
    let finish!: () => void;
    const history = new Promise<void>(resolve => { finish = resolve; });
    invokeMock.mockImplementation(async command => {
      if (command === 'load_sessions') { await history; return { sessionsJson: '[]' }; }
      if (command === 'load_all_project_meta') return { metaJson: '{}' };
      if (command === 'load_project_state') return { stateJson: null };
      return null;
    });
    await act(async () => root.render(<ProjectSwitcherModal onClose={close} />));
    const entry = container.querySelector<HTMLButtonElement>('[data-project-path="/proj/b"]')!;
    await act(async () => { entry.click(); entry.click(); });
    expect(close).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.filter(([command]) => command === 'load_sessions')).toHaveLength(1);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('/proj/b');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('取消');
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(close).toHaveBeenCalledOnce();
    await act(async () => { finish(); await history; });
    expect(useAgentStore.getState().workspacePath).toBe('/proj/a');
    expect(invokeMock.mock.calls.map(([command]) => command)).not.toContain('note_recent_workspace');
    expect(close).toHaveBeenCalledOnce();
  });

  it('N12：失效路径打开失败时提示错误且当前工作区保持原样', async () => {
    const close = vi.fn();
    await act(async () => root.render(<ProjectSwitcherModal onClose={close} />));
    useToastStore.getState().clearToasts();
    invokeMock.mockImplementation(async (command?: string) => {
      if (command === 'load_sessions' || command === 'load_project_state') {
        throw new Error('workspace path not found: /proj/$&/AA$$');
      }
      return undefined;
    });

    const entryButton = Array.from(container.querySelectorAll('button')).find(
      (el) => el.textContent?.includes('/proj/b'),
    );
    act(() => {
      entryButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 当前工作区必须保持原样（不被一起关掉落到空状态）
    expect(useAgentStore.getState().workspacePath).toBe('/proj/a');
    expect(close).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(entryButton);
    // 明确提示用户打开失败
    expect(
      useToastStore.getState().toasts.some((t) => t.message.includes('打开项目失败') && t.message.includes('/proj/$&/AA$$')),
    ).toBe(true);
  });
});
