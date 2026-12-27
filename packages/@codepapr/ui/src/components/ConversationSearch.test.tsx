// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(command: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { ConversationSearch } from './ConversationSearch';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

function msg(id: string, content: string, role: 'user' | 'assistant' = 'user') {
  return { id, role, content, timestamp: 1 };
}

describe('ConversationSearch', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeMock.mockReset().mockResolvedValue(undefined);
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ lang: 'zh-CN' }),
      workspacePath: '/ws',
      sessions: [
        { id: 's-1', name: 'A', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 's-2', name: 'B', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's-1',
      _pendingChatJump: null,
      messages: [msg('m-a1', '苹果 相关讨论')],
      sessionMessages: {
        's-1': [msg('m-a1', '苹果 相关讨论')],
        's-2': [msg('m-b1', '香蕉 相关讨论')],
      },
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
    document.body.innerHTML = '';
  });

  async function typeQuery(text: string): Promise<void> {
    const input = container.querySelector('input');
    if (!input) throw new Error('search input not found');
    act(() => {
      input.focus();
    });
    act(() => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setValue?.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function openFiles(): void {
    const button = Array.from(document.querySelectorAll<HTMLButtonElement>('.search-panel-tab'))
      .find((tab) => tab.textContent === '文件');
    if (!button) throw new Error('file search tab not found');
    act(() => button.click());
  }

  function searchFileMatch(path: string) {
    return { query: 'marker', matches: [{ path, line: 3, preview: 'marker', column: 2 }], truncated: false };
  }

  it('opens the workspace filename search directly from the paged tree', async () => {
    act(() => root.render(<ConversationSearch onNavigateToFile={vi.fn()} />));
    act(() => { window.dispatchEvent(new Event('codepapr:find-project-file')); });
    const input = container.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    expect(input.placeholder).toBe('查找项目文件');
    expect(invokeMock).not.toHaveBeenCalled();
    invokeMock.mockResolvedValueOnce({ entries: [], truncated: false });
    await typeQuery('last.ts');
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith(
      'search_workspace_paths', expect.objectContaining({ workspacePath: '/ws', filesOnly: true }),
    )));
  });

  it('finds the visible user text instead of replacing it with the expanded model prompt', async () => {
    act(() => {
      useAgentStore.setState({ messages: [{ ...msg('visible', '/review file'), promptContent: 'runtime-only expanded instructions' }] });
      root.render(<ConversationSearch onNavigateToFile={vi.fn()} />);
    });
    await typeQuery('  /review  ');
    expect(document.querySelector('.search-panel-item')?.textContent).toContain('/review file');
    expect(document.querySelector('.search-panel-item .text-warn')?.textContent).toBe('/review');
    await typeQuery('runtime-only');
    expect(document.querySelector('.search-panel-item')).toBeNull();
  });

  it('highlights the original text after Unicode case expansion and keeps snippets well-formed', async () => {
    const marker = 'foo[0].*';
    const prefix = 'İ🚀' + 'x'.repeat(24);
    const content = prefix + marker.toUpperCase() + 'a'.repeat(24) + '🚀end';
    act(() => {
      useAgentStore.setState({ messages: [msg('found', content), msg('not-found', 'foo0xyz')] });
      root.render(<ConversationSearch onNavigateToFile={vi.fn()} />);
    });
    await typeQuery(marker);
    const check = () => {
      expect(document.querySelectorAll('.search-panel-item')).toHaveLength(1);
      expect(document.querySelector('.search-panel-item .text-warn')?.textContent).toBe('FOO[0].*');
      const snippet = document.querySelector('.search-panel-item p')!.textContent!;
      expect(new TextDecoder().decode(new TextEncoder().encode(snippet))).toBe(snippet);
    };
    check();
    invokeMock.mockResolvedValueOnce({ matches: [{ path: 'data.txt', line: 1, preview: content, column: 27 }] });
    openFiles();
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce()));
    check();
  });

  it('accepts a very long pasted literal without compiling a giant regex or rendering all of it', async () => {
    const query = 'x'.repeat(40_000) + '.*';
    act(() => {
      useAgentStore.setState({ messages: [msg('long', 'İ' + query.toUpperCase() + 'suffix')] });
      root.render(<ConversationSearch onNavigateToFile={vi.fn()} />);
    });
    await typeQuery(query);
    const text = document.querySelector('.search-panel-item p')!.textContent!;
    expect(text).toMatch(/^İX+…suffix$/);
    expect(text.length).toBeLessThan(200);
  });

  it('does not jump during IME composition and restarts selection when an equally long result list changes', async () => {
    act(() => {
      useAgentStore.setState({ messages: [msg('a', 'old'), msg('b', 'old'), msg('c', 'new'), msg('d', 'new')] });
      root.render(<ConversationSearch onNavigateToFile={vi.fn()} />);
    });
    await typeQuery('old');
    const input = container.querySelector('input')!;
    const key = (key: string, isComposing = false) => act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true }));
    });
    key('Enter', true);
    expect(useAgentStore.getState()._pendingChatJump).toBeNull();
    key('ArrowDown');
    await typeQuery('new');
    key('Enter');
    expect(useAgentStore.getState()._pendingChatJump?.messageId).toBe('c');
    act(() => input.click());
    expect(document.querySelectorAll('.search-panel-item')).toHaveLength(2);
  });

  it('reports file errors separately and retries with the same query', async () => {
    invokeMock.mockRejectedValueOnce(new Error('workspace offline')).mockResolvedValueOnce(searchFileMatch('found.ts'));
    act(() => root.render(<ConversationSearch onNavigateToFile={vi.fn()} />));
    await typeQuery('marker');
    openFiles();
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce()));
    expect(document.body.textContent).not.toContain('无匹配结果');
    expect(document.querySelector('[role=alert]')?.textContent).toContain('workspace offline');
    const retry = [...document.querySelectorAll('button')].find(b => b.textContent === '重试')!;
    act(() => retry.click());
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2)));
    const [command, args] = invokeMock.mock.calls[0];
    const { cancelToken } = args as { cancelToken: string };
    expect(cancelToken).toBeTruthy();
    expect(invokeMock.mock.calls[1]).toEqual([command, { ...args as object, cancelToken: expect.any(String) }]);
    expect(invokeMock.mock.calls[1][1]).not.toMatchObject({ cancelToken });
    expect(document.body.textContent).toContain('found.ts');
  });

  it('does not invent a total for truncated files, and reruns on workspace edits', async () => {
    invokeMock.mockResolvedValueOnce({ ...searchFileMatch('old.ts'), truncated: true, skippedFiles: 4 })
      .mockResolvedValueOnce({ matches: [], truncated: false, skippedFiles: 2 });
    act(() => root.render(<ConversationSearch onNavigateToFile={vi.fn()} />));
    await typeQuery('marker');
    openFiles();
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce()));
    expect(document.body.textContent).not.toContain('前 50 条');
    expect(document.body.textContent).toContain('截断');
    expect(document.body.textContent).toContain('跳过 4');
    act(() => useAgentStore.setState(state => ({ workspaceMutationVersion: state.workspaceMutationVersion + 1 })));
    expect(document.body.textContent).not.toContain('old.ts');
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2)));
    expect(document.body.textContent).toContain('跳过 2');
  });

  it('excludes directories from filename navigation and uses the first file on Enter', async () => {
    invokeMock.mockResolvedValueOnce({ matches: [
      { path: 'docs', name: 'docs', isDir: true }, { path: 'docs/readme.md', name: 'readme.md', isDir: false },
    ], truncated: false });
    const navigate = vi.fn();
    act(() => root.render(<ConversationSearch onNavigateToFile={navigate} />));
    await typeQuery('docs');
    openFiles();
    const name = [...document.querySelectorAll('button')].find(item => item.textContent === '文件名')!;
    act(() => { name.focus(); name.click(); });
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce()));
    expect(invokeMock).toHaveBeenCalledWith('search_workspace_paths', expect.objectContaining({ filesOnly: true }));
    expect(document.querySelectorAll('.search-panel-item')).toHaveLength(1);
    expect(document.activeElement).toBe(container.querySelector('input'));
    act(() => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ path: 'docs/readme.md', line: 1, column: 1 });
  });

  it('N14：切换会话后对话搜索结果失效重算（旧会话结果不残留）', async () => {
    act(() => {
      root.render(<ConversationSearch onNavigateToFile={() => undefined} />);
    });

    await typeQuery('苹果');
    expect(document.body.textContent).toContain('苹果 相关讨论');

    // 切换到会话 B（旧会话 A 没有「香蕉」消息）
    act(() => {
      useAgentStore.setState((state) => ({
        ...state,
        activeSessionId: 's-2',
        messages: state.sessionMessages['s-2'] ?? [],
      }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // 旧会话的搜索结果必须消失，面板基于当前会话重算（无「苹果」命中）
    expect(document.body.textContent).not.toContain('苹果 相关讨论');
    expect(document.body.textContent).toContain('无匹配结果');
  });

  it('N14：切换会话后查询词命中新会话消息时能显示新结果', async () => {
    act(() => {
      root.render(<ConversationSearch onNavigateToFile={() => undefined} />);
    });

    await typeQuery('香蕉');
    expect(document.body.textContent).toContain('无匹配结果');

    act(() => {
      useAgentStore.setState((state) => ({
        ...state,
        activeSessionId: 's-2',
        messages: state.sessionMessages['s-2'] ?? [],
      }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(document.body.textContent).toContain('香蕉 相关讨论');
  });

  it('finds older visible messages when a restored session finishes loading its transcript', async () => {
    act(() => {
      useAgentStore.setState({ messages: [], sessionMessagesLoading: true });
      root.render(<ConversationSearch onNavigateToFile={() => undefined} />);
    });
    await typeQuery('marker');
    expect(document.body.textContent).toContain('暂无对话');

    const transcript = [
      msg('folded-original', 'marker archived message'),
      { ...msg('checkpoint', 'marker hidden checkpoint', 'assistant'), hidden: true },
      { ...msg('carry-forward', 'marker synthetic carry-forward', 'assistant'), synthetic: true, carryForwardInContext: true },
    ];
    act(() => useAgentStore.setState({ messages: transcript, sessionMessagesLoading: false }));

    expect(document.body.textContent).toContain('marker archived message');
    expect(document.body.textContent).not.toContain('marker hidden checkpoint');
    expect(document.body.textContent).not.toContain('marker synthetic carry-forward');
    expect(document.querySelectorAll('.search-panel-item')).toHaveLength(1);
    act(() => document.querySelector<HTMLButtonElement>('.search-panel-item')?.click());
    expect(useAgentStore.getState()._pendingChatJump?.messageId).toBe('folded-original');
  });

  it('cannot open a previous workspace result while the new workspace search is pending', async () => {
    const navigate = vi.fn();
    invokeMock.mockResolvedValueOnce(searchFileMatch('old.ts')).mockResolvedValueOnce(searchFileMatch('new.ts'));
    act(() => root.render(<ConversationSearch onNavigateToFile={navigate} />));
    await typeQuery('marker');
    openFiles();
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1)));
    expect(document.body.textContent).toContain('old.ts');

    act(() => useAgentStore.setState({ workspacePath: '/other-ws' }));

    act(() => container.querySelector('input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(navigate).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('old.ts');
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(2)));
    act(() => document.querySelector<HTMLButtonElement>('.search-panel-item')?.click());
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ path: 'new.ts', line: 3, column: 2, columnEncoding: 'codepoint' });
  });

  it('does not run a hidden search in a newly selected workspace', async () => {
    act(() => root.render(<ConversationSearch onNavigateToFile={() => undefined} />));
    await typeQuery('marker');
    openFiles();
    act(() => container.querySelector('input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    act(() => useAgentStore.setState({ workspacePath: '/other-ws' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('cancels just the replaced content and filename requests and waits for IME commit', async () => {
    const pending: Array<(value: unknown) => void> = [];
    invokeMock.mockImplementation(async command => command === 'cancel_running_command'
      ? true : new Promise(resolve => pending.push(resolve)));
    act(() => root.render(<ConversationSearch onNavigateToFile={vi.fn()} />));
    await typeQuery('中');
    const input = container.querySelector('input')!;
    const elapse = () => act(async () => { await vi.advanceTimersByTimeAsync(350); });
    vi.useFakeTimers();
    try {
      openFiles();
      await elapse();
      const first = invokeMock.mock.calls[0][1] as { cancelToken: string };
      expect(first.cancelToken).toBeTruthy();
      act(() => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
      expect(invokeMock.mock.calls[1]).toEqual(['cancel_running_command', { token: first.cancelToken }]);
      act(() => [...container.querySelectorAll('button')].find(button => button.textContent === '文件名')!.click());
      await elapse();
      expect(invokeMock).toHaveBeenCalledTimes(2);
      act(() => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
      await elapse();
      const [command, args] = invokeMock.mock.calls[2];
      expect(command).toBe('search_workspace_paths');
      const { cancelToken } = args as { cancelToken: string };
      expect(cancelToken).toBeTruthy();
      expect(cancelToken).not.toBe(first.cancelToken);
      act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
      expect(invokeMock.mock.calls[3]).toEqual(['cancel_running_command', { token: cancelToken }]);
      await act(async () => pending.forEach(resolve => resolve(searchFileMatch('stale.ts'))));
      expect(container.textContent).not.toContain('stale.ts');
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards a file response completed after the workspace closes', async () => {
    let respond!: (response: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    act(() => root.render(<ConversationSearch onNavigateToFile={() => undefined} />));
    await typeQuery('marker');
    openFiles();
    await act(async () => vi.waitFor(() => expect(invokeMock).toHaveBeenCalledOnce()));

    act(() => useAgentStore.setState({ workspacePath: '' }));
    await act(async () => respond(searchFileMatch('closed.ts')));

    expect(document.body.textContent).toContain('请先打开工作区');
    expect(document.querySelector('.search-panel-item')).toBeNull();
  });
});
