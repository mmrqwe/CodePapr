// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { normalizeSettings, useAgentStore, type UIMessage } from '../store/agentStore';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { ChatPanel } from './ChatPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./MonacoTextEditor', () => ({ configureMonacoLanguageServices: vi.fn(), colorizeMarkdownCode: vi.fn() }));

const rpc = vi.mocked(invoke);
const get = useAgentStore.getState;
const set = useAgentStore.setState;
const workspacePath = '/fixture/restore';
const plan = {
  targetSha: 'first', workspaceState: 'version1', filesUnchanged: 3,
  filesToRestore: [{ path: 'local.ts', status: 'M' }, { path: 'removed.ts', status: 'D' }],
  filesToDelete: ['removed.ts'], untrackedToDelete: ['new.ts'], dirtyOverwritten: 1,
};
const result = { ok: true, filesRestored: 3, backupSha: 'saved' };

describe('chat reset', () => {
  let root: Root;
  let container: HTMLDivElement;
  let preview: () => Promise<unknown>;
  let execute: () => Promise<unknown>;
  const button = (text: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === text);
  const click = async (text: string) => act(async () => { button(text)!.click(); });
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    preview = async () => plan;
    execute = async () => result;
    rpc.mockReset().mockImplementation(async (command) => {
      if (command === 'restore_plan') return preview();
      if (command === 'restore_execute') return execute();
      if (command === 'save_message_batch') return { revision: 'saved' };
      return null;
    });
    const messages: UIMessage[] = [
      { id: 'same', role: 'user', content: 'old question', timestamp: 1, attachedFiles: [{ name: 'old.txt', size: 3 }] },
      { id: 'answer', role: 'assistant', content: 'answer', timestamp: 2 },
    ];
    set({
      ...useAgentStore.getInitialState(), workspacePath,
      settings: normalizeSettings({ lang: 'en', apiKey: 'fixture' }),
      sessions: ['a', 'b'].map((id) => ({ id, name: id, provider: 'deepseek', model: 'fixture', createdAt: 1, updatedAt: 1 })),
      activeSessionId: 'a', messages, sessionMessages: { a: messages, b: [] },
      _sessionInputState: {
        a: { mode: 'agent', draft: 'current draft', files: [{ id: '1', name: 'latest.ts', size: 1, content: 'x' }], images: [] },
        b: { mode: 'agent', draft: 'other draft', files: [], images: [] },
      },
      _gitReady: true, _messageCheckpoints: { same: { sha: 'first', sessionId: 'a' } },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root.render(<ChatPanel />); });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    await waitForAllProjectStateSaves();
    container.remove();
    vi.unstubAllGlobals();
  });

  it('previews affected files, confirms once and saves the previous input separately', async () => {
    await click('Reset to here');
    expect(dialog()?.contains(document.activeElement)).toBe(true);
    expect(dialog()?.textContent).toContain('Reattach');
    await click('Show details');
    expect(dialog()?.textContent).toContain('new.ts');
    expect(dialog()?.textContent).toContain('local.ts');
    expect(dialog()?.textContent?.split('removed.ts')).toHaveLength(2);
    expect(dialog()?.textContent).toContain('Files to restore: 1');
    const confirm = button('Reset')!;
    await act(async () => { confirm.click(); confirm.click(); });
    expect(rpc.mock.calls.filter(([command]) => command === 'restore_execute')).toEqual([
      ['restore_execute', { workspacePath, targetSha: 'first', expectedWorkspaceState: 'version1' }],
    ]);
    expect(get().messages).toHaveLength(0);
    expect(get()._sessionInputState.a).toMatchObject({ draft: 'old question', files: [], images: [] });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click());
    expect(get()._sessionInputState.a).toMatchObject({ draft: 'current draft', files: [{ name: 'latest.ts' }] });
    expect(get()._sessionInputState.b.draft).toBe('other draft');
  });

  it('allows conversation-only reset without Git and never reuses another session’s snapshot', async () => {
    await act(async () => set({ _gitReady: false, _gitReadyError: 'offline', _messageCheckpoints: { same: { sha: 'b', sessionId: 'b' } } }));
    await click('Reset to here');
    expect(dialog()?.textContent).toContain('no code snapshot');
    await click('Reset');
    expect(get().messages).toHaveLength(0);
    expect(rpc.mock.calls.some(([command]) => command.startsWith('restore_'))).toBe(false);
  });

  it('can cancel while loading, restores focus and ignores the late result', async () => {
    let finish!: (data: unknown) => void;
    preview = () => new Promise((resolve) => { finish = resolve; });
    button('Reset to here')!.focus();
    await click('Reset to here');
    expect(button('Reset')).toBeUndefined();
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(button('Reset to here'));
    await act(async () => finish(plan));
    expect(dialog()).toBeNull();
    expect(get().messages).toHaveLength(2);
  });

  it.each([
    { ...plan, workspaceState: undefined },
    { ...plan, workspaceState: ' ' },
    { ...plan, untrackedToDelete: 'new.ts' },
    { ...plan, filesToRestore: [null] },
    { ...plan, targetSha: 'wrong' },
  ])('requires a valid preview before enabling reset', async (bad) => {
    preview = async () => bad;
    await click('Reset to here');
    expect(dialog()?.textContent).toContain('Failed to load plan');
    expect(button('Reset')).toBeUndefined();
    expect(get().messages).toHaveLength(2);
  });

  it('keeps a slow reset in its original draft and leaves the new session alone', async () => {
    let finish!: (data: unknown) => void;
    execute = () => new Promise((resolve) => { finish = resolve; });
    await click('Reset to here');
    await click('Reset');
    await act(async () => set({ activeSessionId: 'b', messages: [] }));
    await act(async () => finish(result));
    expect(dialog()).toBeNull();
    expect(get()._sessionInputState.a.draft).toBe('old question');
    expect(get()._sessionInputState.b.draft).toBe('other draft');
    expect(container.textContent).not.toContain('messages removed');
  });

  it('restores a blank image-only question without its successor’s files or text', async () => {
    const messages: UIMessage[] = [{
      id: 'same', role: 'user', content: '', timestamp: 1, images: [{ mediaType: 'image/png', data: 'YWJj' }],
    }];
    await act(async () => set({ messages, sessionMessages: { a: messages } }));
    await click('Reset to here');
    await click('Reset');
    expect(get()._sessionInputState.a).toMatchObject({
      draft: '', files: [], images: [{ dataUri: 'data:image/png;base64,YWJj' }],
    });
    expect(get()._sessionInputState.a.unsent?.[0]).toMatchObject({ draft: 'current draft', files: [{ name: 'latest.ts' }] });
  });

  it('leaves the draft intact after a workspace change and puts errors in distinct rows', async () => {
    execute = async () => { throw new Error('SNAPSHOT_WORKSPACE_CHANGED'); };
    await act(async () => set({ _persistenceError: 'disk full', _checkpointError: 'file busy' }));
    const before = get()._sessionInputState.a;
    await click('Reset to here');
    await click('Reset');
    const notices = container.querySelector('[data-chat-notices]')!;
    expect(notices.children).toHaveLength(3);
    expect(notices.textContent).toContain('disk full');
    expect(notices.textContent).toContain('file busy');
    expect(notices.textContent).toContain('Files changed since this preview');
    expect(get()._sessionInputState.a).toBe(before);
    expect(get().messages).toHaveLength(2);
  });

  it('recovers after a rejected history retry and drops stale feedback on session switch', async () => {
    const retry = vi.fn().mockRejectedValueOnce(new Error('offline'));
    await act(async () => set({ _messageLoadFailedSessions: { a: true, b: true }, retryLoadSessionMessages: retry }));
    await click('Retry');
    expect(button('Retry')!.disabled).toBe(false);
    expect(container.textContent).toContain('Reload failed.');
    let finish!: (value: boolean) => void;
    retry.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await click('Retry');
    await act(async () => set({ activeSessionId: 'b', messages: [] }));
    await act(async () => finish(false));
    expect(button('Retry')!.disabled).toBe(false);
    expect(container.textContent).not.toContain('Reload failed.');
  });

  it('offers an undo with a fresh preview and drops a changed target', async () => {
    await click('Reset to here');
    await click('Reset');
    preview = async () => ({ ...plan, targetSha: 'saved', workspaceState: 'version2' });
    await click('Undo reset');
    expect(dialog()?.textContent).toContain('a');
    const replaced = { ...get()._pendingRestoreUndos[0], backupSha: 'unreviewed' };
    await act(async () => set({ _pendingRestoreUndos: [replaced] }));
    await click('Confirm undo');
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
    expect(get()._pendingRestoreUndos).toEqual([replaced]);
    expect(container.textContent).toContain('reset has changed');
  });

  it('requires confirmation for /undo across sessions and keeps unrelated draft files', async () => {
    await click('Reset to here');
    await click('Reset');
    preview = async () => ({ ...plan, targetSha: 'saved', workspaceState: 'version2' });
    await act(async () => set({
      activeSessionId: 'b', messages: [],
      _sessionInputState: { ...get()._sessionInputState, b: { ...get()._sessionInputState.b, draft: '/undo' } },
    }));
    const submit = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    await act(async () => submit());
    expect(dialog()?.textContent).toContain('another session');
    expect(dialog()?.textContent).toContain('a');
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
    await click('Cancel');
    expect(get()._sessionInputState.b.draft).toBe('/undo');
    await act(async () => submit());
    await click('Confirm undo');
    expect(rpc).toHaveBeenCalledWith('restore_undo', { workspacePath, expectedBackupSha: 'saved', expectedWorkspaceState: 'version2' });
    expect(get()._sessionInputState.b.draft).toBe('');
    expect(get().sessionMessages.a).toHaveLength(2);
    expect(get().messages).toEqual([]);
  });

  it('can reset only the conversation without refreshing or modifying workspace files', async () => {
    const version = get().workspaceMutationVersion;
    await click('Reset to here');
    await act(async () => { dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(dialog()?.textContent).toContain('Files will stay as they are');
    await click('Reset');
    expect(get().messages).toHaveLength(0);
    expect(get().workspaceMutationVersion).toBe(version);
    expect(get()._pendingRestoreUndos.at(-1)?.filesRestored).toBe(false);
    await click('Undo reset');
    await click('Confirm undo');
    expect(get().messages).toHaveLength(2);
    expect(get().workspaceMutationVersion).toBe(version);
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  });

  it('offers explicit chat-only undo if the checked-out branch changed', async () => {
    await click('Reset to here');
    await click('Reset');
    preview = async () => { throw new Error('SNAPSHOT_BRANCH_CHANGED'); };
    await click('Undo reset');
    expect(dialog()?.textContent).toContain('branch has changed');
    expect(button('Confirm undo')).toBeUndefined();
    await act(async () => { dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await click('Confirm undo');
    expect(get().messages).toHaveLength(2);
    expect(get()._pendingRestoreUndos).toHaveLength(0);
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  });

  it('does not consume the previous file backup when the workspace is already at the target', async () => {
    const version = get().workspaceMutationVersion;
    preview = async () => ({
      targetSha: 'first', workspaceState: 'same', filesToRestore: [], filesToDelete: [], noChanges: true,
    });
    execute = async () => ({ ok: true, noChanges: true, filesRestored: 0, backupSha: null, backupRef: null });
    await click('Reset to here');
    expect(dialog()?.textContent).toContain('already at this checkpoint');
    await click('Reset');
    expect(get()._pendingRestoreUndos.at(-1)?.filesRestored).toBe(false);
    expect(get().workspaceMutationVersion).toBe(version);
    await click('Undo reset');
    await click('Confirm undo');
    expect(get().messages).toHaveLength(2);
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  });
});
