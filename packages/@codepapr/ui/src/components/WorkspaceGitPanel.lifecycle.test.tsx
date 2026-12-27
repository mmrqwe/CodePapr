// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentStore } from '../store/agentStore';
import { WorkspaceGitPanel } from './WorkspaceGitPanel';
import { RestoreConfirmDialog, restoreError } from './RestoreConfirmDialog';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const sha = 'a'.repeat(40);
const plan = { targetSha: sha, workspaceState: 'disk-preview', filesToRestore: [], filesToDelete: [], filesUnchanged: 1 };
const changed = { ok: true, backupRef: 'backup-1', backupSha: 'backup-1', filesRestored: 1 };
const diff = (text: string) => ({ available: true, stat: '', diff: '+' + text, truncated: false });
const mutation = vi.fn();
const originalMutation = useAgentStore.getState().noteWorkspaceMutation;

function delayNext(command: string) {
  let resolve!: (value: unknown) => void;
  const result = new Promise((finish) => { resolve = finish; });
  invokeMock.mockImplementationOnce((name) => {
    if (name !== command) throw new Error(`Expected ${command}, got ${name}`);
    return result;
  });
  return async (value: unknown) => {
    expect(invokeMock).toHaveBeenCalledWith(command, expect.anything());
    await act(async () => { resolve(value); });
  };
}

describe('workspace Git interactions', () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = async (workspacePath: string) => {
    await act(async () => {
      root.render(<WorkspaceGitPanel workspacePath={workspacePath} isExpanded lang="en" />);
    });
  };
  const button = (label: string) => {
    const match = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.includes(label));
    if (!match) throw new Error(`Missing button ${label}`);
    return match;
  };
  const click = async (label: string) => { await act(async () => { button(label).click(); }); };
  const input = async (value: string) => {
    const field = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAgentStore.setState({ noteWorkspaceMutation: mutation.mockClear() });
    invokeMock.mockReset().mockImplementation(async (command, args) => {
      switch (command) {
        case 'git_status': return { available: true, isRepo: true, branch: 'main', entries: [
          { path: 'shared.ts', indexStatus: ' ', worktreeStatus: 'M', isUntracked: false },
          { path: 'new.ts', indexStatus: '?', worktreeStatus: '?', isUntracked: true },
        ] };
        case 'git_branch_list': return [{ name: 'main', isCurrent: true }, { name: 'other' }];
        case 'git_log': return [{ sha, shortHash: 'aaaaaaa', message: 'One', refs: [], timestamp: 1234 }];
        case 'git_diff': return diff('current-' + args.workspacePath);
        case 'read_text_file': return { content: 'partial', truncatedByBytes: true };
        case 'restore_plan': return plan;
        case 'git_restore_files_plan': return {
          workspaceState: 'disk-state', filesToRestore: ['shared.ts'], filesToDelete: [],
        };
        default: throw new Error('Unexpected command ' + command);
      }
    });
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    useAgentStore.setState({ noteWorkspaceMutation: originalMutation });
  });

  it('keeps the previous status while a busy shadow repository retries and recovers on demand', async () => {
    vi.useFakeTimers();
    try {
      await render('/a');
      const normal = invokeMock.getMockImplementation()!;
      let blocked = true;
      invokeMock.mockClear().mockImplementation(async (command, args) => {
        if (command !== 'git_status') return normal(command, args);
        return blocked
          ? { available: false, isRepo: false, message: 'SNAPSHOT_BUSY: fixture' }
          : { available: true, isRepo: true, entries: [] };
      });
      const requests = () => invokeMock.mock.calls.filter(([cmd]) => cmd === 'git_status');
      await click('Refresh');
      expect(container.textContent).toContain('shared.ts');
      expect(invokeMock.mock.calls.some(([cmd]) => cmd === 'snapshot_ensure')).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(requests()).toHaveLength(3);
      expect(container.textContent).toContain('shared.ts');
      expect(container.textContent).toContain('Another operation');
      expect(container.textContent).not.toContain('SNAPSHOT_BUSY');
      blocked = false;
      await click('Retry');
      expect(requests()).toHaveLength(4);
      expect(container.textContent).not.toContain('shared.ts');
      expect(container.textContent).not.toContain('Another operation');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not replay a busy commit or replace a restore conflict with a retry message', async () => {
    await render('/a');
    await input('keep my draft');
    invokeMock.mockResolvedValueOnce({ ok: false, message: 'SNAPSHOT_BUSY: fixture' });
    await click('Commit Selected');
    expect(container.textContent).toContain('Another operation');
    expect(container.querySelector('textarea')?.value).toBe('keep my draft');
    expect(invokeMock.mock.calls.filter(([name]) => name === 'git_commit')).toHaveLength(1);
    expect(restoreError('RPC error [-32000]: SNAPSHOT_BUSY: fixture', 'zh-CN')).toContain('请稍后重试');
    expect(restoreError('SNAPSHOT_WORKSPACE_CHANGED: SNAPSHOT_BUSY', 'en')).toContain('Files changed');
  });

  it('ignores a retry response after another workspace opened', async () => {
    vi.useFakeTimers();
    try {
      invokeMock.mockResolvedValueOnce({ available: false, isRepo: false, message: 'SNAPSHOT_BUSY' });
      await render('/a');
      const finish = delayNext('git_status');
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      await render('/b');
      await finish({ available: true, isRepo: true, entries: [] });
      expect(container.textContent).toContain('shared.ts');
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels delayed busy retries on a manual refresh or a workspace change', async () => {
    vi.useFakeTimers();
    try {
      await render('/a');
      const busy = { available: false, isRepo: false, message: 'SNAPSHOT_BUSY: fixture' };
      const requests = () => invokeMock.mock.calls.filter(([cmd]) => cmd === 'git_status').map(([, args]) => args.workspacePath);
      invokeMock.mockClear().mockResolvedValueOnce(busy);
      await click('Refresh');
      await click('Refresh');
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(requests()).toEqual(['/a', '/a']);
      expect(container.textContent).not.toContain('Another operation');
      invokeMock.mockClear().mockRejectedValueOnce(new Error('RPC error [-32000]: SNAPSHOT_BUSY: fixture'));
      await click('Refresh');
      expect(container.textContent).toContain('shared.ts');
      invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [] });
      await render('/b');
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(requests()).toEqual(['/a', '/b']);
      expect(container.textContent).not.toContain('shared.ts');
      expect(container.textContent).not.toContain('Another operation');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['project change', 'manual refresh'])('re-reads a pending inline diff after %s', async (action) => {
    await render('/a');
    const finish = delayNext('git_diff');
    await click('shared.ts');
    if (action === 'project change') await render('/b');
    else await click('Refresh');
    await click('shared.ts');
    await finish(diff('stale'));
    expect(container.textContent).not.toContain('+stale');
    expect(container.textContent).toContain(action === 'project change' ? '+current-/b' : '+current-/a');
  });

  it('reads the exact filename in the commit selection for paths containing replacement markers', async () => {
    const path = "src/price $& $' $$.txt";
    invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
      { path, indexStatus: ' ', worktreeStatus: 'M', isUntracked: false },
    ] });
    await render('/a');
    expect(container.querySelector('input[type="checkbox"]')?.getAttribute('aria-label')).toBe(`Include ${path} in next commit`);
  });

  it.each([true, false])('rejects ambiguous wildcard results from a legacy host (file list provided: %s)', async (hasFiles) => {
    invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
      { path: '[a].txt', indexStatus: ' ', worktreeStatus: 'M', isUntracked: false },
    ] });
    await render('/a');
    invokeMock.mockResolvedValueOnce({
      ...diff('neighboring content'), stat: 'neighboring statistics',
      files: hasFiles ? ['[a].txt', 'a.txt'].map(path => ({ path, additions: 1, deletions: 1 })) : undefined,
    });
    await click('[a].txt');
    expect(container.textContent).not.toContain('neighboring');
    expect(container.textContent).toContain('Unable to load the diff for this file');
    expect(button('Copy Current Diff').disabled).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith('git_diff', {
      workspacePath: '/a', staged: false, pathspecs: ['[a].txt'], literalPaths: true,
    });
  });

  it('requests both literal sides of a renamed file and allows a matching response', async () => {
    invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
      { path: '[new].txt', oldPath: '[old].txt', indexStatus: 'R', worktreeStatus: 'M', isUntracked: false },
    ] });
    await render('/a');
    invokeMock.mockResolvedValueOnce({
      ...diff('more edits'), files: [{ oldPath: '[old].txt', path: '[new].txt', additions: 1, deletions: 0 }],
    });
    await click('[new].txt');
    expect(invokeMock).toHaveBeenCalledWith('git_diff', {
      workspacePath: '/a', staged: false, pathspecs: ['[old].txt', '[new].txt'], literalPaths: true,
    });
    expect(container.textContent).toContain('+more edits');
    expect(button('Copy Current Diff').disabled).toBe(false);
  });

  it('does not clear the clipboard for an added file removed again before committing', async () => {
    invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
      { path: 'removed.txt', indexStatus: 'A', worktreeStatus: 'D', isUntracked: false },
    ] });
    await render('/a');
    invokeMock.mockResolvedValueOnce({ available: true, stat: '', diff: '', files: [], truncated: false });
    await click('removed.txt');
    expect(button('Copy Current Diff').disabled).toBe(true);
  });

  it('compares a staged deletion recreated on disk against HEAD instead of treating it as a new file', async () => {
    invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
      { path: 'recreated.txt', indexStatus: 'D', worktreeStatus: '?', isUntracked: true },
    ] });
    await render('/a');
    await click('recreated.txt');
    expect(container.textContent).toContain('+current-/a');
    expect(invokeMock).not.toHaveBeenCalledWith('read_text_file', expect.anything());
  });

  it('refreshes the editor comparison without navigating and leaves a newer selection alone', async () => {
    const navigate = vi.fn();
    const refresh = vi.fn();
    const selected = { path: 'shared.ts', indexStatus: ' ', worktreeStatus: 'M', mode: 'unstaged' as const };
    const show = async (file: typeof selected | null) => {
      await act(async () => root.render(<WorkspaceGitPanel isExpanded lang="en" workspacePath="/a"
        selectedGitFile={file} onRefreshGitFile={refresh} onSelectGitFile={navigate} />));
    };
    await show(null);
    await show(selected);
    expect(refresh).not.toHaveBeenCalled();
    await click('Refresh');
    expect(refresh).toHaveBeenCalledExactlyOnceWith(selected);
    expect(refresh.mock.calls[0][0]).not.toBe(selected);
    const finish = delayNext('git_status');
    await click('Refresh');
    await show(null);
    await finish({ available: true, isRepo: true, entries: [] });
    expect(refresh).toHaveBeenCalledOnce();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('updates a changed comparison on a watcher refresh and skips redundant reads', async () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const selected = { path: 'shared.ts', indexStatus: ' ', worktreeStatus: 'M', mode: 'unstaged' as const };
    const signal = async () => {
      await act(async () => { useAgentStore.setState(s => ({ workspaceMutationVersion: s.workspaceMutationVersion + 1 })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(401); });
    };
    try {
      await act(async () => root.render(<WorkspaceGitPanel isExpanded lang="en" workspacePath="/a"
        selectedGitFile={selected} onRefreshGitFile={refresh} />));
      await signal();
      expect(refresh).not.toHaveBeenCalled();
      invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [
        { path: 'shared.ts', indexStatus: ' ', worktreeStatus: 'D', isUntracked: false },
      ] });
      await signal();
      expect(refresh).toHaveBeenCalledExactlyOnceWith({ ...selected, worktreeStatus: 'D' });
      invokeMock.mockResolvedValueOnce({ available: true, isRepo: true, entries: [] });
      await signal();
      expect(refresh).toHaveBeenLastCalledWith(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks an untracked file truncated even if its first bytes fit on a single line', async () => {
    await render('/a');
    await click('new.ts');
    expect(container.textContent).toContain('The diff is long and was truncated.');
    expect(container.textContent).toContain('Line counts unavailable');
    expect([...container.querySelectorAll('span')].map(span => span.textContent)).not.toContain('+1');
    expect(container.textContent).not.toContain('1 hunks');
  });

  it('uses complete host counts for a shortened diff without guessing the number of hunks', async () => {
    await render('/a');
    invokeMock.mockResolvedValueOnce({
      ...diff('shown'), truncated: true,
      files: [{ path: 'shared.ts', status: 'M', additions: 1234, deletions: 56 }],
    });
    await click('shared.ts');
    expect(container.textContent).toContain('+1234');
    expect(container.textContent).toContain('-56');
    expect(container.textContent).not.toContain('hunks');
  });

  it('keeps a restore target visible even when line counts could not be measured', async () => {
    invokeMock.mockResolvedValueOnce({
      ...plan, filesToRestore: [{ path: 'missing.txt', status: 'M', lineStatsUnavailable: true, additions: 0, deletions: 0 }],
    });
    await act(async () => {
      root.render(<RestoreConfirmDialog workspacePath="/a" targetSha={sha} targetLabel="One"
        lang="en" onConfirm={vi.fn()} onCancel={vi.fn()} />);
    });
    await click('Show details');
    expect(container.textContent).toContain('missing.txt');
    expect(container.textContent).toContain('Line counts unavailable');
    expect(container.textContent).not.toContain('+0');
  });

  it.each(['git_branch_checkout', 'restore_execute', 'git_restore_files'])(
    'ignores the previous workspace’s %s result even after returning', async (command) => {
      await render('/a');
      if (command === 'restore_execute') {
        await click('History');
        await click('Set as reset target');
        await click('Rollback to Selected');
      } else if (command === 'git_restore_files') {
        await click('Discard Local Changes');
      }
      if (command === 'git_branch_checkout') await click('Branch');
      const finish = delayNext(command);
      if (command === 'git_branch_checkout') {
        const select = container.querySelector('select[aria-label="Current branch"]') as HTMLSelectElement;
        await act(async () => {
          select.value = 'other';
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
      } else {
        await click(command === 'restore_execute' ? 'Confirm Restore' : 'Discard changes');
      }
      await render('/b');
      await render('/a');
      await finish(changed);
      expect(mutation).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain('Undo rollback');
      expect(container.textContent).not.toContain('Switched to branch');
    },
  );

  it.each(['/a', '/b'])('keeps a newer commit draft in %s when a previous commit completes', async (path) => {
    await render('/a');
    await input('old draft');
    const finish = delayNext('git_commit');
    await click('Commit Selected');
    await render(path);
    await input('new draft');
    await finish(changed);
    expect(container.querySelector('textarea')?.value).toBe('new draft');
  });

  it('shows only the paths actually affected and restores focus on Escape', async () => {
    await render('/a');
    const open = button('Discard Local Changes');
    open.focus();
    await click('Discard Local Changes');
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('shared.ts');
    expect(dialog.textContent).not.toContain('new.ts');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => { dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(open);
    expect(invokeMock).not.toHaveBeenCalledWith('git_restore_files', expect.anything());
  });

  it.each([null, {}, { workspaceState: '', filesToRestore: ['shared.ts'], filesToDelete: [] },
    { workspaceState: 'state', filesToRestore: [''], filesToDelete: [] },
    { workspaceState: 'state', filesToRestore: [], filesToDelete: [] }])(
    'blocks an incomplete or empty discard plan (%o)', async (result) => {
      await render('/a');
      invokeMock.mockResolvedValueOnce(result);
      await click('Discard Local Changes');
      expect(container.querySelector('[role="dialog"]')).toBeTruthy();
      expect([...container.querySelectorAll('button')].some((item) =>
        item.textContent === 'Discard changes' && !item.disabled)).toBe(false);
      expect(mutation).not.toHaveBeenCalled();
    },
  );

  it('never proceeds with a stale preview and retries with the new plan', async () => {
    await render('/a');
    await click('Discard Local Changes');
    invokeMock.mockResolvedValueOnce({ ok: false, message: 'SNAPSHOT_WORKSPACE_CHANGED', backupRef: null });
    await click('Discard changes');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('Files changed');
    expect(mutation).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith('git_restore_files', expect.objectContaining({
      pathspecs: null, expectedWorkspaceState: 'disk-state',
    }));
    invokeMock.mockResolvedValueOnce({
      workspaceState: 'new-state', filesToRestore: ['updated.ts'], filesToDelete: ['outdated.ts'],
    });
    await click('Retry');
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('updated.ts');
    expect(dialog.textContent).toContain('outdated.ts');
    expect(dialog.textContent).not.toContain('shared.ts');
    invokeMock.mockResolvedValueOnce(changed);
    await click('Discard changes');
    expect(invokeMock).toHaveBeenCalledWith('git_restore_files', expect.objectContaining({
      expectedWorkspaceState: 'new-state',
    }));
    expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining(['updated.ts', 'outdated.ts']));
  });

  it('requests one plan per open in StrictMode and shows affected paths beyond the first page', async () => {
    const fallback = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (name, args) => name === 'git_restore_files_plan' ? {
      workspaceState: 'snapshot', filesToRestore: ['shared.ts'],
      filesToDelete: Array.from({ length: 72 }, (_, index) => 'dir/item-' + index + '.txt'),
    } : fallback(name, args));
    await act(async () => root.render(<StrictMode><WorkspaceGitPanel workspacePath="/a" isExpanded lang="en" /></StrictMode>));
    await click('Discard Local Changes');
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(invokeMock.mock.calls.filter(([name]) => name === 'git_restore_files_plan')).toHaveLength(1);
    expect(dialog.textContent).toContain('Files to delete (72)');
    expect(dialog.textContent).not.toContain('dir/item-71.txt');
    await click('Show more');
    expect(dialog.textContent).toContain('dir/item-71.txt');
  });

  it('requests one restore preview in StrictMode', async () => {
    await act(async () => {
      root.render(<StrictMode><RestoreConfirmDialog workspacePath="/a" targetSha={sha} targetLabel="One"
        lang="en" onConfirm={vi.fn()} onCancel={vi.fn()} /></StrictMode>);
    });
    expect(invokeMock.mock.calls.filter(([name]) => name === 'restore_plan')).toHaveLength(1);
  });

  it('asks for the selected untracked file only', async () => {
    await render('/a');
    await click('new.ts');
    invokeMock.mockResolvedValueOnce({
      workspaceState: 'untracked', filesToRestore: [], filesToDelete: ['new.ts'],
    });
    await click('Discard file');
    const planArgs = { workspacePath: '/a', pathspecs: ['new.ts'], source: null, includeUntracked: true };
    expect(invokeMock).toHaveBeenCalledWith('git_restore_files_plan', planArgs);
    const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain('new.ts');
    expect(dialog.textContent).toContain('Files to delete');
    invokeMock.mockResolvedValueOnce(changed);
    const submit = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Discard file')!;
    await act(async () => { submit.click(); });
    expect(invokeMock).toHaveBeenCalledWith('git_restore_files', { ...planArgs, expectedWorkspaceState: 'untracked' });
    expect(mutation).toHaveBeenCalledExactlyOnceWith(['new.ts']);
  });

  it('does not submit a second discard before the confirmation button re-renders', async () => {
    await render('/a');
    await click('Discard Local Changes');
    const confirm = button('Discard changes');
    const finish = delayNext('git_restore_files');
    await act(async () => { confirm.click(); confirm.click(); });
    expect(invokeMock.mock.calls.filter(([name]) => name === 'git_restore_files')).toHaveLength(1);
    await finish(changed);
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Undo rollback');
  });

  it.each([null, { ...plan, workspaceState: undefined }, { ...plan, targetSha: 'other' }])('rejects a missing or mismatched restore plan (%o)', async (preview) => {
    invokeMock.mockResolvedValueOnce(preview);
    await act(async () => {
      root.render(<RestoreConfirmDialog workspacePath="/a" targetSha={sha} targetLabel="One"
        lang="en" onConfirm={() => undefined} onCancel={() => undefined} />);
    });
    expect(container.textContent).toContain('Failed to load plan');
    expect(container.textContent).not.toContain('Confirm Restore');
  });

  it('submits a restore only once and drops its result when the preview changes', async () => {
    const onConfirm = vi.fn();
    const show = async (workspacePath: string) => {
      await act(async () => {
        root.render(<RestoreConfirmDialog workspacePath={workspacePath} targetSha={sha} targetLabel="One"
          lang="en" onConfirm={onConfirm} onCancel={() => undefined} />);
      });
    };
    await show('/a');
    const finish = delayNext('restore_execute');
    const confirm = button('Confirm Restore');
    await act(async () => { confirm.click(); confirm.click(); });
    expect(invokeMock.mock.calls.filter(([name]) => name === 'restore_execute')).toHaveLength(1);
    await show('/b');
    await finish(changed);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(button('Confirm Restore').disabled).toBe(false);
  });
});
