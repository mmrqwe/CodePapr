// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, openMock, listenMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  openMock: vi.fn(),
  listenMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: openMock,
}));

vi.mock('./CodePreviewPanel', async () => {
  const React = await import('react');
  return {
    CodePreviewPanel: () => React.createElement('div', { 'data-testid': 'code-preview-panel' }),
  };
});

vi.mock('./WorkspaceInsightPanel', async () => {
  const React = await import('react');
  return {
    WorkspaceInsightPanel: () => React.createElement('div', { 'data-testid': 'workspace-insight-panel' }),
  };
});

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { cancelBackgroundWorkspaceWork } from '../store/internals/backgroundDiagnostics';
import { clearLanguageIntelligenceWorkspace } from '../utils/languageIntelligence';
import { CodingWorkbench } from './CodingWorkbench';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('CodingWorkbench', () => {
  let container: HTMLDivElement;
  let root: Root;
  let watcherCallback: (() => void) | null;

  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    listenMock.mockReset();
    watcherCallback = null;
    // `listen` captures the `workspace-files-changed` handler so tests can
    // simulate native watcher events (replacing the old 1.5s poll).
    listenMock.mockImplementation(async (event: string, cb: () => void) => {
      if (event === 'workspace-files-changed') {
        watcherCallback = cb;
      }
      return () => undefined;
    });
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings(),
      workspacePath: '/tmp/codepapr-workspace',
      workspaceMutationVersion: 0,
      sessions: [],
      activeSessionId: null,
      messages: [],
      sessionMessages: {},
      projectDiagnosticsReport: null,
      isLoading: false,
      showSettings: false,
    }));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    cancelBackgroundWorkspaceWork();
    clearLanguageIntelligenceWorkspace(useAgentStore.getState().workspacePath);
    container.remove();
  });

  async function renderTree(selectedPath: string | null = null) {
    await act(async () => {
      root.render(<CodingWorkbench selectedPath={selectedPath} selectedGitFile={null}
        previewPlacement="hidden" onSelectPath={() => undefined} />);
    });
  }

  const listing = (path: string, mtimeMs = 1) => ({
    root: '', entries: [{ path, name: path, isDir: false, bytes: 10, mtimeMs }], truncated: false,
  });

  const directory = (path: string) => ({
    root: '', entries: [{ path, name: path.split('/').at(-1), isDir: true, bytes: 0, hasChildren: true }], truncated: false,
  });

  it('provides keyboard-accessible page controls and a project-wide file search outside the tree', async () => {
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd !== 'list_workspace_files') return;
      const start = args?.page?.direction === 'after' ? 1 : 0;
      return { ...listing(start ? 'z.ts' : 'a.ts'), truncated: true, page: { start, total: 2 } };
    });
    await renderTree();
    const button = (name: string) => [...container.querySelectorAll('button')].find(el => el.textContent === name)!;
    const next = button('下一页');
    expect(next.tabIndex).toBe(0);
    expect(next.closest('[role=tree]')).toBeNull();
    const search = vi.fn();
    window.addEventListener('codepapr:find-project-file', search, { once: true });
    act(() => button('查找项目文件').click());
    expect(search).toHaveBeenCalledOnce();
    await act(async () => { next.focus(); next.click(); next.click(); });
    expect(document.activeElement).toBe(next);
    expect(next.getAttribute('aria-disabled')).toBe('true');
    expect(container.textContent).toContain('2–2 / 2');
    expect(container.querySelectorAll('[role=treeitem]')).toHaveLength(1);
    expect(container.querySelector('[role=treeitem]')?.getAttribute('title')).toBe('z.ts');
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'list_workspace_files')).toHaveLength(2);
    await act(async () => button('上一页').click());
    expect(container.querySelector('[role=treeitem]')?.getAttribute('title')).toBe('a.ts');
  });

  it('can reveal the same search result again after paging away from the selected file', async () => {
    invokeMock.mockImplementation(async (cmd, args) => {
      if (cmd !== 'list_workspace_files') return;
      const start = args?.page?.direction === 'after' ? 1 : 0;
      return { ...listing(start ? 'z.ts' : 'a.ts'), truncated: true, page: { start, total: 2 } };
    });
    const navigate = () => act(async () => root.render(
      <CodingWorkbench selectedPath="a.ts" selectedGitFile={null}
        selectedLocation={{ path: 'a.ts', line: 1, column: 1 }} previewPlacement="hidden" onSelectPath={() => {}} />,
    ));
    await navigate();
    await act(async () => [...container.querySelectorAll('button')].find(el => el.textContent === '下一页')!.click());
    expect(container.querySelector('[role=treeitem]')?.getAttribute('title')).toBe('z.ts');
    await navigate();
    expect(container.querySelector('[aria-selected=true]')?.getAttribute('title')).toBe('a.ts');
  });

  it('reveals a file opened from search beyond the initial tree depth, loading only its missing ancestors', async () => {
    const parent = 'a/b/c/d/e/f/g';
    const target = parent + '/nested/deep.ts';
    invokeMock.mockImplementation(async (command: string, args?: { relativePath?: string }) => {
      if (command !== 'list_workspace_files') return;
      if (args?.relativePath === parent) return directory(parent + '/nested');
      if (args?.relativePath === parent + '/nested') return listing(target);
      const parts = parent.split('/');
      const ancestors = parts.map((_, i) => directory(parts.slice(0, i + 1).join('/')).entries[0]);
      return { entries: [...ancestors, directory('other').entries[0]], truncated: false };
    });
    await renderTree(target);
    expect(container.querySelector('[aria-selected="true"]')?.getAttribute('title')).toBe(target);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'list_workspace_files')
      .map(([, args]) => args.relativePath)).toEqual([undefined, parent, parent + '/nested']);
  });

  it('removes stale child rows on a failed watcher refresh and allows retry by expanding again', async () => {
    let fail = false;
    invokeMock.mockImplementation(async (command: string, args?: { relativePath?: string }) => {
      if (command !== 'list_workspace_files') return;
      if (!args?.relativePath) return directory('src');
      if (fail) throw new Error('cannot read folder');
      return listing('src/a.ts');
    });
    await renderTree();
    const src = () => container.querySelector<HTMLButtonElement>('[title="src"]')!;
    await act(async () => src().click());
    expect(container.textContent).toContain('src/a.ts');
    fail = true;
    await act(async () => watcherCallback?.());
    expect(container.textContent).toContain('cannot read folder');
    expect(container.textContent).not.toContain('src/a.ts');
    expect(src().getAttribute('aria-expanded')).toBe('false');
    fail = false;
    await act(async () => src().click());
    expect(container.textContent).toContain('src/a.ts');
    expect(container.textContent).not.toContain('cannot read folder');
  });

  it('uses one initial directory query and drops the previous workspace response', async () => {
    let complete!: (v: ReturnType<typeof listing>) => void;
    const first = new Promise<ReturnType<typeof listing>>((resolve) => { complete = resolve; });
    invokeMock.mockImplementation(async (command: string, args?: { workspacePath: string }) => {
      if (command !== 'list_workspace_files') return;
      return args?.workspacePath === '/two' ? listing('new.ts') : first;
    });
    await renderTree();
    await act(async () => { useAgentStore.setState({ workspacePath: '/two' }); });
    await act(async () => complete(listing('old.ts')));
    expect(container.textContent).toContain('new.ts');
    expect(container.textContent).not.toContain('old.ts');
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'list_workspace_files')).toHaveLength(2);
  });

  it('refreshes the preview after a same-size external edit', async () => {
    let modified = 1;
    invokeMock.mockImplementation(async (command: string) =>
      command === 'list_workspace_files' ? listing('a.ts', modified) : undefined);
    await renderTree();
    const initial = useAgentStore.getState().workspaceMutationVersion;
    modified = 2;
    await act(async () => {
      watcherCallback?.();
      await new Promise((r) => setTimeout(r, 250));
    });
    expect(useAgentStore.getState().workspaceMutationVersion).toBeGreaterThan(initial);
  });

  it('keeps a native change while hidden even when size and mtime are unchanged, but ignores a plain focus', async () => {
    invokeMock.mockImplementation(async (command: string) =>
      command === 'list_workspace_files' ? listing('stable.txt') : undefined);
    await renderTree('stable.txt');
    const version = () => useAgentStore.getState().workspaceMutationVersion;
    const initial = version();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.useFakeTimers();
    try {
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(250);
        hidden.mockReturnValue(true);
        watcherCallback?.();
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(version()).toBe(initial);
      await act(async () => {
        hidden.mockReturnValue(false);
        document.dispatchEvent(new Event('visibilitychange'));
        watcherCallback?.();
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(version()).toBe(initial + 1);
    } finally {
      hidden.mockRestore();
      vi.useRealTimers();
    }
  });

  it('coalesces rather than drops a final change while a watcher refresh is in flight', async () => {
    let complete!: (v: ReturnType<typeof listing>) => void;
    let current: Promise<ReturnType<typeof listing>> = Promise.resolve(listing('one.ts'));
    invokeMock.mockImplementation(async (command: string) => command === 'list_workspace_files' ? current : undefined);
    await renderTree();
    await act(async () => {
      current = new Promise<ReturnType<typeof listing>>((resolve) => { complete = resolve; });
      watcherCallback?.();
      current = Promise.resolve(listing('last.ts'));
      watcherCallback?.();
      complete(listing('two.ts'));
    });
    await flushEffects();
    expect(container.textContent).toContain('last.ts');
    expect(container.textContent).not.toContain('two.ts');
  });

  it('refreshes the file tree after the system mutates workspace files', async () => {
    let includeNewFile = false;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== 'list_workspace_files') {
        return undefined;
      }

      const entries = [
        {
          path: 'README.md',
          name: 'README.md',
          isDir: false,
          bytes: 12,
        },
      ];

      if (includeNewFile) {
        entries.push({
          path: 'NEW.md',
          name: 'NEW.md',
          isDir: false,
          bytes: 8,
        });
      }

      return {
        root: '/tmp/codepapr-workspace',
        entries,
        truncated: false,
      };
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });

    await flushEffects();
    expect(container.textContent).toContain('README.md');
    const initialCalls = invokeMock.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(1);

    act(() => {
      includeNewFile = true;
      useAgentStore.getState().noteWorkspaceMutation(['NEW.md']);
    });

    // Simulate the native watcher emitting a change event (the agent's file
    // write would trigger this in the real app).
    await act(async () => {
      watcherCallback?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain('NEW.md');
  });

  it('N21：文件树加载失败时显示错误与重试入口，而非误导性的「没有文件」', async () => {
    let failListing = true;
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') {
        if (failListing) {
          throw new Error('permission denied');
        }
        return {
          root: '/tmp/codepapr-workspace',
          entries: [{ path: 'README.md', name: 'README.md', isDir: false, bytes: 12 }],
          truncated: false,
        };
      }
      // 自愈 effect 只对默认项目生效：返回不同路径跳过重建
      if (command === 'ensure_default_project') {
        return { path: '/tmp/some-other-project' };
      }
      return undefined;
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });
    await flushEffects();
    await flushEffects();

    // 加载失败：绝不显示「没有文件」，而是可见的错误与重试入口
    expect(container.textContent).not.toContain('没有文件');
    expect(container.textContent).toContain('文件列表加载失败');
    expect(container.textContent).toContain('permission denied');

    // 重试成功：树恢复显示
    failListing = false;
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('重新加载')
    );
    expect(retry).not.toBeNull();
    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flushEffects();
    await flushEffects();

    expect(container.textContent).toContain('README.md');
    expect(container.textContent).not.toContain('文件列表加载失败');
  });

  it('does not schedule any startup LSP warmup from the workbench shell', async () => {
    vi.useFakeTimers();

    try {
      invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        if (
          command === 'save_project_state' ||
          command === 'start_workspace_watcher' ||
          command === 'stop_workspace_watcher'
        ) {
          return undefined;
        }

        if (command === 'list_workspace_files') {
          return {
            root: '/tmp/codepapr-workspace',
            entries: [
              {
                path: 'src/App.tsx',
                name: 'App.tsx',
                isDir: false,
                bytes: 24,
              },
              {
                path: 'src/util.ts',
                name: 'util.ts',
                isDir: false,
                bytes: 20,
              },
            ],
            truncated: false,
          };
        }

        if (command === 'read_text_file') {
          const relativePath = String(args?.relativePath ?? '');
          if (relativePath === 'package.json') {
            return {
              path: relativePath,
              content: JSON.stringify({ name: 'codepapr' }),
              bytes: 0,
            };
          }

          return {
            path: relativePath,
            content: relativePath.endsWith('.tsx') ? 'export function App() { return null; }' : 'export const x = 1;',
            bytes: 0,
          };
        }

        if (command === 'lsp_open_document') {
          return {
            message: {
              opened: true,
              diagnostics: [],
              server: {
                languageId: 'typescript',
                serverFamily: 'typescript',
                running: true,
                command: 'typescript-language-server --stdio',
                toolOrigin: 'managed',
                toolSource: 'workspace',
                toolLabel: 'typescript-language-server',
                managedCachePath: null,
                pid: 123,
                openDocuments: 1,
                stderrTail: [],
              },
            },
          };
        }

        if (command === 'lsp_request') {
          return { message: { result: [] } };
        }

        throw new Error(`Unexpected command: ${command}`);
      });

      await act(async () => {
        root.render(
          <CodingWorkbench
            selectedPath={null}
            selectedGitFile={null}
            selectedLocation={null}
            previewPlacement="hidden"
            onSelectPath={() => undefined}
          />
        );
      });

      await act(async () => {
        vi.advanceTimersByTime(0);
        await Promise.resolve();
      });
      expect(invokeMock.mock.calls.some(([command]) => command === 'lsp_open_document')).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(450);
        await Promise.resolve();
      });

      expect(invokeMock.mock.calls.filter(([command]) => command === 'lsp_open_document')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows the file tree tab first and switches to the ProjectGraph panel in hidden preview mode', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') {
        return {
          root: '/tmp/codepapr-workspace',
          entries: [
            {
              path: 'README.md',
              name: 'README.md',
              isDir: false,
              bytes: 12,
            },
            {
              path: 'app.ts',
              name: 'app.ts',
              isDir: false,
              bytes: 100,
            },
          ],
          truncated: false,
        };
      }
      return undefined;
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });

    await flushEffects();

    const fileTreeButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === '文件夹'
    );
    const projectGraphButton = [...container.querySelectorAll('button')].find(
      (button) => button.getAttribute('aria-label') === '项目图谱'
    );

    expect(fileTreeButton?.getAttribute('aria-pressed')).toBe('true');
    expect(projectGraphButton?.getAttribute('aria-pressed')).toBe('false');
    expect(container.textContent).toContain('README.md');

    const insightPanel = container.querySelector('[data-testid="workspace-insight-panel"]');
    expect(insightPanel?.parentElement?.hidden).toBe(true);

    await act(async () => {
      projectGraphButton?.click();
    });

    const visibleInsightPanel = container.querySelector('[data-testid="workspace-insight-panel"]');
    expect(visibleInsightPanel).toBe(insightPanel);
    expect(visibleInsightPanel?.parentElement?.hidden).toBe(false);
    expect(projectGraphButton?.getAttribute('aria-pressed')).toBe('true');
  });

  it('lazily loads a directory subtree when the user expands an unloaded directory', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_workspace_files') {
        if (args?.relativePath === 'src') {
          return {
            root: '/tmp/codepapr-workspace',
            entries: [
              {
                path: 'src/App.tsx',
                name: 'App.tsx',
                isDir: false,
                bytes: 24,
                hasChildren: false,
              },
              {
                path: 'src/components',
                name: 'components',
                isDir: true,
                bytes: 0,
                hasChildren: true,
              },
            ],
            truncated: false,
          };
        }
        return {
          root: '/tmp/codepapr-workspace',
          entries: [
            {
              path: 'README.md',
              name: 'README.md',
              isDir: false,
              bytes: 12,
              hasChildren: false,
            },
            {
              path: 'src',
              name: 'src',
              isDir: true,
              bytes: 0,
              hasChildren: true,
            },
          ],
          truncated: false,
        };
      }
      return undefined;
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });

    await flushEffects();
    expect(container.textContent).toContain('README.md');
    expect(container.textContent).toContain('src');
    expect(container.textContent).not.toContain('App.tsx');

    const srcButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'src'
    );
    expect(srcButton).toBeTruthy();

    await act(async () => {
      srcButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('App.tsx');
    const lazyCall = invokeMock.mock.calls.find(
      ([command, args]) => command === 'list_workspace_files' && args?.relativePath === 'src'
    );
    expect(lazyCall).toBeTruthy();
  });

  it('does not expand a directory whose lazy load failed, and retries on the next click', async () => {
    let lazyLoadFails = true;
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command !== 'list_workspace_files') {
        return undefined;
      }
      if (args?.relativePath === 'src') {
        if (lazyLoadFails) {
          throw new Error('磁盘读取失败');
        }
        return {
          root: '/tmp/codepapr-workspace',
          entries: [
            {
              path: 'src/App.tsx',
              name: 'App.tsx',
              isDir: false,
              bytes: 24,
              hasChildren: false,
            },
          ],
          truncated: false,
        };
      }
      return {
        root: '/tmp/codepapr-workspace',
        entries: [
          { path: 'README.md', name: 'README.md', isDir: false, bytes: 12, hasChildren: false },
          { path: 'src', name: 'src', isDir: true, bytes: 0, hasChildren: true },
        ],
        truncated: false,
      };
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });

    await flushEffects();
    expect(container.textContent).toContain('README.md');
    expect(container.textContent).toContain('src');

    const srcButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'src'
    );
    expect(srcButton).toBeTruthy();

    // 第一次点击：懒加载失败 → 不得展开（不显示子文件），并展示错误提示
    await act(async () => {
      srcButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).not.toContain('App.tsx');
    expect(container.textContent).toContain('文件列表加载失败');

    // 第二次点击：重试成功 → 展开并清除错误
    lazyLoadFails = false;
    await act(async () => {
      srcButton?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain('App.tsx');
    expect(container.textContent).not.toContain('文件列表加载失败');
  });

  it('closeWorkspace 后 projectGraphLoading 重置为 false，不再卡在初始化浮层', async () => {
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') {
        return {
          root: '/tmp/proj-A',
          entries: [
            { path: 'README.md', name: 'README.md', isDir: false, bytes: 12 },
            { path: 'main.ts', name: 'main.ts', isDir: false, bytes: 50 },
          ],
          truncated: false,
        };
      }
      return undefined;
    });

    useAgentStore.setState({
      workspacePath: '/tmp/proj-A',
      projectGraphLoading: false,
    });

    await act(async () => {
      root.render(
        <CodingWorkbench
          selectedPath={null}
          selectedGitFile={null}
          selectedLocation={null}
          previewPlacement="hidden"
          onSelectPath={() => undefined}
        />
      );
    });

    await flushEffects();

    // The background build status is visible until completion or workspace closure.
    expect(useAgentStore.getState().projectGraphLoading).toBe(true);

    // 关闭当前项目
    await act(async () => {
      useAgentStore.getState().closeWorkspace();
    });

    await flushEffects();

    // 关闭后 projectGraphLoading 应为 false，UI 不再卡在「正在初始化工作区」
    expect(useAgentStore.getState().projectGraphLoading).toBe(false);
    expect(useAgentStore.getState().workspacePath).toBe('');
    expect(useAgentStore.getState().projectGraphPhase).toBeNull();
  });
});
