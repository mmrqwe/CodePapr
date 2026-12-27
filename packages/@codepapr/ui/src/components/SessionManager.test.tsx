// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async () => ({} as unknown)),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('../utils/projectStorage', () => ({
  saveProjectStateDirect: vi.fn(async () => undefined),
  saveSession: vi.fn(async () => undefined),
  saveMessageBatch: vi.fn(async () => ({ revision: 'history-revision', changed: true })),
  captureMessageBatchBaseline: vi.fn(() => ({})),
  deleteSessionById: vi.fn(async () => undefined),
  archiveSessionById: vi.fn(async () => undefined),
  restoreSessionById: vi.fn(async () => undefined),
  loadArchivedSessions: vi.fn(async () => []),
  saveProjectMeta: vi.fn(async () => undefined),
  enqueueProjectStateSave: vi.fn(async (_path: string, writer: () => Promise<void>) => {
    await writer();
  }),
  loadSessions: vi.fn(async () => []),
  loadContextSurface: vi.fn(async () => null),
  saveContextSurface: vi.fn(async () => undefined),
}));

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { attachmentScope, scheduleImport } from './chat/attachmentQueue';
import { SessionManager } from './SessionManager';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('SessionManager', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ lang: 'zh-CN' }),
      workspacePath: '/tmp/codepapr-session-manager',
      sessions: [
        { id: 's-1', name: '任务 1', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 's-2', name: '任务 2', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      archivedSessions: [],
      activeSessionId: 's-1',
      sessionMessagesLoading: false,
      _restoringConversation: false,
      messages: [],
      sessionMessages: {
        's-1': [{ id: 'u-1', role: 'user', content: '已有对话', timestamp: 1 }],
        's-2': [],
      },
      isLoading: false,
      _messageLoadFailedSessions: {},
      _pendingRestoreUndos: [],
      _sessionInputState: {},
      queuedMessages: {},
      loadingSessionId: null,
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
    vi.restoreAllMocks();
  });

  function clickArchiveButton(index: number): void {
    const buttons = Array.from(
      container.querySelectorAll('button[title="归档会话：从侧栏移出，内容保留，可在设置中恢复"]')
    );
    act(() => {
      buttons[index]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  async function openLongHistory() {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(170);
    const sample = useAgentStore.getState().sessions[0]!;
    const sessions = Array.from({ length: 3000 }, (_, i) => ({ ...sample, id: 's-' + i, name: 'Task ' + i }));
    useAgentStore.setState({ sessions, activeSessionId: 's-1500', sessionMessages: { 's-1500': [], 's-2999': [] } });
    await act(async () => { root.render(<SessionManager />); });
    const view = container.querySelector<HTMLElement>('[role="list"]')!;
    return { sessions, view, current: () => view.querySelector<HTMLButtonElement>('button[aria-current]')! };
  }

  it('keeps a long session history bounded, preserving manual scroll on rename and background activity', async () => {
    const { view, current, sessions } = await openLongHistory();
    expect(container.querySelectorAll('button').length).toBeLessThan(70);
    expect(current().textContent).toBe('Task 1500');
    expect(view.scrollTop).toBeGreaterThan(50_000);
    act(() => { view.scrollTop = 3400; view.dispatchEvent(new Event('scroll')); });
    expect(view.textContent).toContain('Task 100');
    const renamed = { ...sessions[1500]!, name: 'New title' };
    act(() => useAgentStore.setState({ sessions: sessions.map(s => s.id === renamed.id ? renamed : s) }));
    expect(view.scrollTop).toBe(3400);
    expect(current().textContent).toBe('New title');
    act(() => useAgentStore.setState({ sessions: [renamed, ...sessions.filter(s => s.id !== renamed.id)] }));
    expect(view.scrollTop).toBe(3434);
    act(() => useAgentStore.setState({ activeSessionId: 's-101' }));
    expect(view.scrollTop).toBe(3434);
    act(() => useAgentStore.setState({ activeSessionId: 's-2900' }));
    expect(current().textContent).toBe('Task 2900');
    expect(view.scrollTop).toBeGreaterThan(98_000);
    await act(async () => { container.querySelector('button')!.click(); });
    expect(view.scrollTop).toBe(0);
    expect(current().closest('[role="listitem"]')?.getAttribute('aria-posinset')).toBe('1');
  });

  it('moves focus across windows without changing selection until activation and keeps a deletion target scoped', async () => {
    const { view, current } = await openLongHistory();
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    act(() => current().focus());
    press('End');
    expect(document.activeElement?.textContent).toBe('Task 2999');
    expect(current().textContent).toBe('Task 1500');
    press('Home');
    expect(document.activeElement?.textContent).toBe('Task 0');
    expect(view.scrollTop).toBe(0);
    press('ArrowDown');
    expect(document.activeElement?.textContent).toBe('Task 1');
    act(() => { view.scrollTop = 34_000; view.dispatchEvent(new Event('scroll')); });
    expect(document.activeElement?.textContent).toBe('Task 1');
    press('End');
    const last = document.activeElement as HTMLButtonElement;
    await act(async () => { last.click(); });
    expect(current()).toBe(last);
    const remove = last.closest('[role="listitem"]')!.querySelector<HTMLButtonElement>('button[aria-describedby]')!;
    expect(document.getElementById(remove.getAttribute('aria-describedby')!)).toBe(last);
    await act(async () => { remove.focus(); remove.click(); });
    expect(useAgentStore.getState().sessions.at(-1)?.id).toBe('s-2998');
    expect(useAgentStore.getState().archivedSessions).toEqual([]);
    expect(view.contains(document.activeElement)).toBe(true);
  });

  it('archives a browsed row without moving focus to the offscreen active session', async () => {
    const { view, current } = await openLongHistory();
    act(() => { view.scrollTop = 3400; view.dispatchEvent(new Event('scroll')); });
    const archive = view.querySelector<HTMLButtonElement>('[aria-posinset="103"] button[aria-describedby]')!;
    await act(async () => { archive.focus(); archive.click(); });
    expect(current().textContent).toBe('Task 1500');
    expect(useAgentStore.getState().archivedSessions[0]?.id).toBe('s-102');
    expect(document.activeElement?.textContent).toBe('Task 103');
    expect(view.scrollTop).toBe(3400);
  });

  it('keeps the visible selection in view when the pane shrinks but respects a manual scroll', async () => {
    let resized!: () => void;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const { view } = await openLongHistory();
      const top = view.scrollTop;
      let height = 68;
      Object.defineProperty(view, 'clientHeight', { get: () => height });
      act(() => resized());
      expect(view.scrollTop).toBeGreaterThan(top);
      act(() => { view.scrollTop = 3400; view.dispatchEvent(new Event('scroll')); });
      height = 136;
      act(() => resized());
      expect(view.scrollTop).toBe(3400);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bridges a Tab boundary when the focused row is far outside the scrolled window', async () => {
    const { view, current } = await openLongHistory();
    act(() => { current().focus(); view.scrollTop = 0; view.dispatchEvent(new Event('scroll')); });
    const tab = (shiftKey: boolean) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
    });
    tab(true);
    const described = document.activeElement?.getAttribute('aria-describedby');
    expect(document.getElementById(described!)?.textContent).toBe('Task 1499');
    act(() => { view.scrollTop = 0; view.dispatchEvent(new Event('scroll')); });
    // The selected row is pinned. Further forward traversal is native.
    const archive = current().closest('[role="listitem"]')!.querySelector<HTMLButtonElement>('button[aria-describedby]')!;
    act(() => archive.focus());
    tab(false);
    expect(document.activeElement?.textContent).toBe('Task 1501');
    expect(current().textContent).toBe('Task 1500');
  });

  it('keeps keyboard focus on the create button after the final removal', async () => {
    useAgentStore.setState(state => ({ sessions: state.sessions.slice(1), activeSessionId: 's-2' }));
    await act(async () => root.render(<SessionManager />));
    const remove = container.querySelector<HTMLButtonElement>('button[aria-describedby]')!;
    await act(async () => { remove.focus(); remove.click(); });
    expect(container.querySelector('[role="list"]')).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('button'));
  });

  it('does not steal focus from another action after a slow history read or a background selection', async () => {
    const onOpenChat = vi.fn();
    useAgentStore.setState({ sessionMessagesLoading: true });
    await act(async () => { root.render(<SessionManager onOpenChat={onOpenChat} />); });
    const current = container.querySelector<HTMLButtonElement>('button[aria-current]')!;
    act(() => current.focus());
    await act(async () => current.click());
    expect(onOpenChat).not.toHaveBeenCalled();
    expect(current.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector('[role="status"]')?.textContent).toContain('正在加载会话消息');
    act(() => container.querySelector<HTMLButtonElement>('button[title="任务 2"]')!.focus());
    await act(async () => { useAgentStore.setState({ sessionMessagesLoading: false }); });
    expect(current.hasAttribute('aria-busy')).toBe(false);
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => { useAgentStore.setState({ activeSessionId: 's-2' }); });
    expect(onOpenChat).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-current]')!.click());
    expect(onOpenChat).toHaveBeenCalledOnce();
  });

  it('stays in the preview while a restore blocks opening or creating another session', async () => {
    const onOpenChat = vi.fn();
    useAgentStore.setState({ _restoringConversation: true });
    await act(async () => { root.render(<SessionManager onOpenChat={onOpenChat} />); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[title="任务 2"]')!.click();
      container.querySelector<HTMLButtonElement>('button')!.click();
    });
    expect(onOpenChat).not.toHaveBeenCalled();
    expect(useAgentStore.getState().activeSessionId).toBe('s-1');
    expect(useAgentStore.getState().sessions).toHaveLength(2);
  });

  it('归档会话后从侧栏移除并保留到 archivedSessions', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');

    await act(async () => {
      root.render(<SessionManager />);
    });
    clickArchiveButton(0);

    const state = useAgentStore.getState();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(state.sessions.map((s) => s.id)).toEqual(['s-2']);
    expect(state.archivedSessions.map((s) => s.id)).toEqual(['s-1']);
  });

  it('有对话的会话显示归档而不是删除', async () => {
    await act(async () => {
      root.render(<SessionManager />);
    });

    expect(container.querySelectorAll('button[title="删除空会话：尚未产生对话，可直接移除"]').length).toBe(1);
    expect(container.querySelectorAll('button[title="归档会话：从侧栏移出，内容保留，可在设置中恢复"]').length).toBe(1);
    expect(container.textContent).toContain('归档');
    const labels = Array.from(container.querySelectorAll('button[aria-describedby]'), (button) =>
      document.getElementById(button.getAttribute('aria-describedby')!)?.textContent);
    expect(labels).toEqual(['任务 1', '任务 2']);
  });

  it('历史读取失败时占位的空列表不能触发永久删除', async () => {
    useAgentStore.setState({ _messageLoadFailedSessions: { 's-2': true } });
    await act(async () => { root.render(<SessionManager />); });
    expect(container.querySelector('button[title="删除空会话：尚未产生对话，可直接移除"]')).toBeNull();
    clickArchiveButton(1);
    expect(useAgentStore.getState().archivedSessions.map((s) => s.id)).toEqual(['s-2']);
  });

  it('附件仍在读取时仅保护它所属的会话', async () => {
    await act(async () => { root.render(<SessionManager />); });
    let complete!: () => void;
    scheduleImport(attachmentScope('s-2'), {
      isValid: state => state.sessions.some(session => session.id === 's-2'),
      read: () => new Promise<void>(done => { complete = done; }),
      onError: vi.fn(),
    });
    try {
      clickArchiveButton(0);
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      const remove = container.querySelector<HTMLButtonElement>('button[title^="删除空会话"]')!;
      await act(async () => remove.click());
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('附件');
      expect(useAgentStore.getState().sessions.map(s => s.id)).toEqual(['s-2']);
    } finally {
      await act(async () => complete());
    }
  });

  it('有未发送附件或草稿的会话允许取消删除，确认后才清理', async () => {
    useAgentStore.setState({ _sessionInputState: {
      's-2': { mode: 'agent', draft: '不要丢失', files: [], images: [] },
    } });
    await act(async () => { root.render(<SessionManager />); });
    const button = container.querySelector<HTMLButtonElement>('button[title^="删除空会话"]')!;
    await act(async () => { button.click(); });
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('草稿');
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(useAgentStore.getState()._sessionInputState['s-2'].draft).toBe('不要丢失');
    await act(async () => { button.click(); });
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')!.click(); });
    expect(useAgentStore.getState().sessions.map((s) => s.id)).toEqual(['s-1']);
    expect(useAgentStore.getState()._sessionInputState['s-2']).toBeUndefined();
  });

  it('键盘选择会话，正在执行的任务归档前提示且可取消', async () => {
    useAgentStore.setState({ isLoading: true, loadingSessionId: 's-1' });
    await act(async () => { root.render(<SessionManager />); });
    expect(container.querySelector('button[aria-current]')?.textContent).toContain('任务 1');
    clickArchiveButton(0);
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('任务会停止');
    expect(useAgentStore.getState().sessions).toHaveLength(2);
    useAgentStore.setState({ isLoading: false, loadingSessionId: null });
  });

  it('空会话点击删除后从侧栏移除且不进入归档', async () => {
    await act(async () => {
      root.render(<SessionManager />);
    });

    const deleteButton = container.querySelector(
      'button[title="删除空会话：尚未产生对话，可直接移除"]'
    );
    act(() => {
      deleteButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const state = useAgentStore.getState();
    expect(state.sessions.map((s) => s.id)).toEqual(['s-1']);
    expect(state.archivedSessions).toEqual([]);
  });
});
