// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('./MonacoDiffEditor', async () => {
  const React = await import('react');
  return {
    MonacoDiffEditor: (props: { originalValue?: string; modifiedValue?: string }) =>
      React.createElement(
        'div',
        { 'data-testid': 'monaco-diff-editor' },
        `${props.originalValue ?? ''}|${props.modifiedValue ?? ''}`
      ),
  };
});

import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { CodeReviewPanel } from './CodeReviewPanel';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function flushEffects(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('CodeReviewPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'diff_snapshots') {
        return [
          { path: 'src/app.ts', oldPath: null, status: 'M', additions: 2, deletions: 1, patch: null },
        ];
      }
      if (command === 'snapshot_file_content') {
        return `snapshot:${String(args?.sha ?? '')}:${String(args?.path ?? '')}`;
      }
      if (command === 'read_text_file') {
        return { content: `worktree:${String(args?.relativePath ?? '')}` };
      }
      throw new Error(`unexpected command: ${command}`);
    });

    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/workspace',
      settings: normalizeSettings({ lang: 'zh-CN' }),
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

  const renderRange = async (baseRef = 'base', headRef = 'WORKTREE') => {
    await act(async () => {
      root.render(<CodeReviewPanel scope={{ baseRef, headRef }} onClose={() => undefined} />);
    });
  };
  const diff = () => container.querySelector('[data-testid="monaco-diff-editor"]')?.textContent;
  const select = async (path: string) => {
    const button = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.endsWith(path));
    expect(button).toBeDefined();
    await act(async () => { button!.click(); });
  };

  it('ignores a stale listing and resets selection across workspaces and ranges', async () => {
    let finish!: (files: unknown[]) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await renderRange('old');
    await renderRange('current');
    await act(async () => { finish([{ path: 'stale.ts', status: 'M' }]); });
    expect(container.textContent).not.toContain('stale.ts');
    expect(diff()).toContain('snapshot:current:src/app.ts');

    invokeMock.mockResolvedValueOnce([{ path: 'new-project.ts', status: 'M' }]);
    await act(async () => { useAgentStore.setState({ workspacePath: '/other' }); });
    expect(diff()).toBe('snapshot:current:new-project.ts|worktree:new-project.ts');
    expect(invokeMock).not.toHaveBeenCalledWith('read_text_file', expect.objectContaining({
      workspacePath: '/other', relativePath: 'src/app.ts',
    }));
  });

  it('hides the previous diff while loading and ignores late file reads', async () => {
    invokeMock.mockResolvedValueOnce(['a.ts', 'b.ts', 'c.ts'].map((path) => ({ path, status: 'M' })));
    await renderRange();
    expect(diff()).toContain('a.ts');
    let finish!: (content: string) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await select('b.ts');
    expect(diff()).toBeUndefined();
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    await select('c.ts');
    await act(async () => { finish('late b'); });
    expect(diff()).toBe('snapshot:base:c.ts|worktree:c.ts');
  });

  it('uses empty sides only for additions and deletions, and follows the old name for renames', async () => {
    invokeMock.mockResolvedValueOnce([
      { path: 'new.ts', status: 'A' }, { path: 'gone.ts', status: 'D' },
      { path: 'renamed.ts', oldPath: 'original.ts', status: 'R' },
    ]);
    await renderRange();
    expect(diff()).toBe('|worktree:new.ts');
    await select('gone.ts');
    expect(diff()).toBe('snapshot:base:gone.ts|');
    await select('renamed.ts');
    expect(diff()).toBe('snapshot:base:original.ts|worktree:renamed.ts');
    expect(invokeMock).toHaveBeenCalledTimes(5);
  });

  it('shows failed reads without fabricating a deletion and clears the error on a new selection', async () => {
    invokeMock.mockResolvedValueOnce([{ path: 'a.ts', status: 'M' }, { path: 'b.ts', status: 'M' }])
      .mockResolvedValueOnce('original').mockRejectedValueOnce('read denied');
    await renderRange();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('read denied');
    expect(diff()).toBeUndefined();
    await select('b.ts');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(diff()).toBe('snapshot:base:b.ts|worktree:b.ts');
  });

  it('allows retrying the same file after a snapshot read fails without a message', async () => {
    invokeMock.mockResolvedValueOnce([{ path: 'gone.ts', status: 'D' }]).mockRejectedValueOnce('');
    await renderRange();
    expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(diff()).toBeUndefined();
    await select('gone.ts');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(diff()).toBe('snapshot:base:gone.ts|');
  });

  it('retries the initial listing without closing the dialog and returns keyboard focus on Escape', async () => {
    const opener = document.body.appendChild(document.createElement('button'));
    const close = vi.fn();
    opener.focus();
    try {
      invokeMock.mockRejectedValueOnce(new Error('repository busy'));
      const render = () => act(async () => root.render(
        <CodeReviewPanel scope={{ baseRef: 'base', headRef: 'WORKTREE' }} onClose={close} />,
      ));
      await render();
      const retry = container.querySelector<HTMLButtonElement>('[role=alert] button');
      expect(retry?.textContent).toBe('重试');
      retry!.focus();
      await act(async () => retry!.click());
      expect(diff()).toContain('worktree:src/app.ts');
      expect(container.querySelector('[role=dialog]')?.contains(document.activeElement)).toBe(true);
      const focus = container.querySelector<HTMLButtonElement>('button[aria-current=true]')!;
      focus.focus();
      for (const event of [{ repeat: true }, { isComposing: true }, {}]) {
        focus.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, ...event }));
      }
      expect(close).toHaveBeenCalledOnce();
      await act(async () => root.render(null));
      expect(document.activeElement).toBe(opener);
    } finally {
      opener.remove();
    }
  });

  it('updates the selected worktree file after a mutation, falls back on removal and skips fixed revisions', async () => {
    const refresh = () => act(async () => {
      useAgentStore.setState(state => ({ workspaceMutationVersion: state.workspaceMutationVersion + 1 }));
    });
    let revision = 1;
    const files = [{ path: 'a.ts', status: 'M' }, { path: 'b.ts', status: 'M' }];
    invokeMock.mockImplementation(async (command, args) => {
      if (command === 'diff_snapshots') return [...files];
      if (command === 'read_text_file') return { content: args.relativePath + revision };
      return 'snapshot';
    });
    await renderRange();
    await select('b.ts');
    revision++;
    await refresh();
    expect(diff()).toBe('snapshot|b.ts2');
    files.pop();
    await refresh();
    expect(diff()).toBe('snapshot|a.ts2');
    await renderRange('base', 'commit');
    invokeMock.mockClear();
    await refresh();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each([{ truncatedByBytes: true }, { truncatedByRange: true }, { locationLine: 8 }])(
    'refuses an incomplete working tree diff (%o)', async (partial) => {
      invokeMock.mockResolvedValueOnce([{ path: 'partial.ts', status: 'A' }])
        .mockResolvedValueOnce({ content: 'first lines', ...partial });
      await renderRange();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('无法显示完整差异');
      expect(diff()).toBeUndefined();
    },
  );

  it('loads compare-with-current from the shadow repo instead of workspace git CLI', async () => {
    const baseSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await act(async () => {
      root.render(
        <CodeReviewPanel
          scope={{ baseRef: baseSha, headRef: 'WORKTREE' }}
          onClose={() => undefined}
        />
      );
    });
    await flushEffects();
    await flushEffects();

    expect(invokeMock).toHaveBeenCalledWith('diff_snapshots', {
      workspacePath: '/workspace',
      fromSha: baseSha,
      toSha: 'WORKTREE',
    });
    expect(invokeMock).toHaveBeenCalledWith('snapshot_file_content', {
      workspacePath: '/workspace',
      sha: baseSha,
      path: 'src/app.ts',
      maxBytes: 5_000_000,
    });
    expect(invokeMock).toHaveBeenCalledWith('read_text_file', {
      workspacePath: '/workspace',
      relativePath: 'src/app.ts',
      maxBytes: 5_000_000,
    });
    expect(invokeMock.mock.calls.some(([command]) => command === 'run_workspace_command')).toBe(
      false
    );

    expect(container.textContent).toContain('src/app.ts');
    expect(container.textContent).toContain('当前工作区');
    expect(container.querySelector('[data-testid="monaco-diff-editor"]')?.textContent).toBe(
      `snapshot:${baseSha}:src/app.ts|worktree:src/app.ts`
    );
  });

  it('loads compare-with-previous as two shadow-repo refs, including parent revparse', async () => {
    const headSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const parentRef = `${headSha}~1`;
    await act(async () => {
      root.render(
        <CodeReviewPanel
          scope={{ baseRef: parentRef, headRef: headSha }}
          onClose={() => undefined}
        />
      );
    });
    await flushEffects();
    await flushEffects();

    expect(invokeMock).toHaveBeenCalledWith('diff_snapshots', {
      workspacePath: '/workspace',
      fromSha: parentRef,
      toSha: headSha,
    });
    expect(invokeMock).toHaveBeenCalledWith('snapshot_file_content', {
      workspacePath: '/workspace',
      sha: parentRef,
      path: 'src/app.ts',
      maxBytes: 5_000_000,
    });
    expect(invokeMock).toHaveBeenCalledWith('snapshot_file_content', {
      workspacePath: '/workspace',
      sha: headSha,
      path: 'src/app.ts',
      maxBytes: 5_000_000,
    });
    expect(invokeMock.mock.calls.some(([command]) => command === 'run_workspace_command')).toBe(
      false
    );
  });
});
