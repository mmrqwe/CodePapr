// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useAgentStore } from '../store/agentStore';
import { readRestoreHistory } from '../store/internals/restoreHistory';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { RecoveryNotice } from './RecoveryNotice';
import { withGitRecovery } from './gitRecovery';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const path = '/project';
const sha = 'd'.repeat(40);
const error = 'SNAPSHOT_RESTORE_PARTIAL: ' + sha + ': file.txt changed';
const rpc = vi.mocked(invoke);
const get = useAgentStore.getState;
let host: HTMLDivElement;
let root: Root;

async function click(text: string) {
  const button = [...host.querySelectorAll('button')].find(el => el.textContent === text);
  expect(button, text).toBeTruthy();
  await act(async () => button!.click());
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.mockReset().mockImplementation(async command => {
    if (command === 'restore_plan') return {
      workspaceState: 'reviewed', targetSha: sha, filesUnchanged: 0, filesToDelete: ['current.ts'],
      filesToRestore: [{ path: 'previous.ts', status: 'M' }],
    };
    return null;
  });
  useAgentStore.setState({ ...useAgentStore.getInitialState(), workspacePath: path });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<RecoveryNotice lang="en" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  await waitForAllProjectStateSaves();
  host.remove();
  vi.unstubAllGlobals();
});

it('restores the exact pre-failure backup after reopening, only after a fresh preview', async () => {
  await act(async () => {
    await withGitRecovery(path, async () => ({
      ok: false, filesRestored: 0, filesDeleted: 0, backupRef: 'refs/backup', backupSha: sha, error,
    }));
    await waitForAllProjectStateSaves();
  });
  const meta = rpc.mock.calls.find(([cmd, args]) => cmd === 'save_project_meta' &&
    (args as { key: string }).key === 'pending_restore_undos');
  const saved = JSON.parse((meta![1] as { value: string }).value);
  const entries = readRestoreHistory(saved, path, new Set());
  expect(entries).toHaveLength(1);
  await act(async () => {
    useAgentStore.setState({ ...useAgentStore.getInitialState(), workspacePath: path, _pendingRestoreUndos: entries });
  });
  await click('Review backup');
  await click('Show details');
  expect(host.textContent).toContain('current.ts');
  expect(host.textContent).toContain('previous.ts');
  await click('Cancel');
  expect(get()._pendingRestoreUndos.at(-1)).toBe(entries[0]);
  expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  await click('Review backup');
  await click('Restore backup');
  expect(rpc).toHaveBeenCalledWith('restore_undo', {
    workspacePath: path, expectedBackupSha: sha, expectedWorkspaceState: 'reviewed',
  });
  expect(get()._pendingRestoreUndos).toEqual([]);
  expect(host.textContent).toBe('');
});

it('can keep current files after a failed undo without removing the earlier entry', async () => {
  const older = { workspacePath: path, sessionId: null, backupSha: 'older',
    filesRestored: true, truncatedMessages: [], removedCheckpoints: {} };
  await act(async () => {
    useAgentStore.setState({ _pendingRestoreUndos: [older] });
    await expect(withGitRecovery(path, async () => {
      throw new Error('RPC error [-32000]: ' + error);
    })).rejects.toThrow(error);
    await waitForAllProjectStateSaves();
  });
  await click('Review backup');
  await act(async () => host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click());
  await click('Keep current files');
  expect(get()._pendingRestoreUndos).toEqual([older]);
  expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
});

it('ignores untrusted error text and stale activity even after returning to the same path', async () => {
  await act(async () => {
    await withGitRecovery(path, async () => ({
      action: 'discard', ok: false, backupRef: null, message: 'Unrelated: ' + error,
    }));
    await withGitRecovery(path, async () => {
      get().closeWorkspace();
      useAgentStore.setState({ workspacePath: path });
      return { action: 'discard', ok: false, backupRef: sha, message: error };
    });
  });
  expect(get()._pendingRestoreUndos).toHaveLength(0);
  expect(host.textContent).toBe('');
});
