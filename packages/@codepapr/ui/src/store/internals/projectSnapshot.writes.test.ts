import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { waitForAllProjectStateSaves, waitForPendingProjectStateSave } from '../../utils/projectStorage';
import { toast } from '../toastStore';
import { saveCurrentProjectState } from './projectSnapshot';
import { ProjectSaveBaseline } from './projectSaveBaseline';
import { maintainContextSurface } from './contextSurfaceStore';
import type { AgentState } from './types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./contextSurfaceStore', () => ({ maintainContextSurface: vi.fn(async () => true) }));
vi.mock('../toastStore', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));

const rpc = vi.mocked(invoke);
const calls = (name: string) => rpc.mock.calls.filter(([cmd]) => cmd === name)
  .map(([, args]) => args as Record<string, unknown>);

function fixture(path: string) {
  return {
    workspacePath: path, activeSessionId: 's',
    sessions: [{ id: 's', name: 'Review', model: 'local', provider: 'local', createdAt: 1 }],
    sessionMessages: { s: [{ id: 'u', role: 'user', content: 'Review', timestamp: 1 }] },
    settings: { lang: 'en' }, skillEnabledById: {}, conversationStats: {},
    sessionConversationStats: {}, projectDiagnosticsReport: null,
    _pendingRestoreUndos: [], _saveBaseline: new ProjectSaveBaseline(),
  } as unknown as AgentState;
}

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockReset().mockResolvedValue({ revision: 'stored' });
});

describe('writes after the first desktop snapshot', () => {
  it('retries only a failed field at exit, bound to this workspace and the last acknowledged value', async () => {
    const state = fixture('/retry-one-field');
    const other = fixture('/unrelated');
    await saveCurrentProjectState(state);
    await saveCurrentProjectState(other);
    state.skillEnabledById.review = false;
    rpc.mockReset().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    await saveCurrentProjectState(state);
    expect(state._saveBaseline.hasMetadataErrors).toBe(true);
    rpc.mockClear();
    await other._saveBaseline.retryMetadata(other.workspacePath);
    await state._saveBaseline.retryMetadata(other.workspacePath);
    expect(rpc).not.toHaveBeenCalled();
    await state._saveBaseline.retryMetadata(state.workspacePath);
    expect(calls('save_project_meta')).toEqual([{
      workspacePath: '/retry-one-field', key: 'skill_enabled_by_id',
      retry: { value: '{"review":false}', expected: '{}' },
    }]);
    expect(state._saveBaseline.hasMetadataErrors).toBe(false);
    expect(rpc).toHaveBeenCalledOnce();
  });

  it('only lets newer queued versions supersede failed metadata and never retries an old value', async () => {
    const state = fixture('/new-version');
    await saveCurrentProjectState(state);
    rpc.mockReset().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined);
    await saveCurrentProjectState({ ...state, skillEnabledById: { review: true } });
    const updated = { ...state, skillEnabledById: { review: false } };
    const newer = saveCurrentProjectState(updated);
    await state._saveBaseline.retryMetadata(state.workspacePath);
    await newer;
    expect(calls('save_project_meta')).toHaveLength(2);
    expect(calls('save_project_meta')[1].retry).toEqual({ value: '{"review":false}', expected: '{}' });
    expect(state._saveBaseline.hasMetadataErrors).toBe(false);
    rpc.mockRejectedValueOnce(new Error('busy'));
    await saveCurrentProjectState(state);
    await state._saveBaseline.retryMetadata(state.workspacePath);
    expect(calls('save_project_meta').at(-1)?.retry).toEqual({ value: '{}', expected: '{"review":false}' });
  });

  it('does no IPC for the same state and writes only the changed metadata plus the compatibility snapshot', async () => {
    const state = fixture('/meta');
    await saveCurrentProjectState(state);
    expect(calls('save_project_meta')).toHaveLength(6);
    rpc.mockClear();
    await saveCurrentProjectState({ ...state, sessionMessages: { ...state.sessionMessages } });
    expect(rpc).not.toHaveBeenCalled();
    state.skillEnabledById.lsp = false;
    await saveCurrentProjectState(state);
    expect(rpc.mock.calls.map(([cmd]) => cmd)).toEqual(['save_project_meta', 'save_project_state']);
    expect(calls('save_project_meta')[0]).toMatchObject({ key: 'skill_enabled_by_id', value: '{"lsp":false}' });
    expect(JSON.parse(String(calls('save_project_state')[0].stateJson)).skillEnabledById).toEqual({ lsp: false });
  });

  it('detects in-place edits and retries changed metadata and snapshot writes after failures', async () => {
    const state = fixture('/retry');
    await saveCurrentProjectState(state);
    rpc.mockClear();
    state.sessionMessages.s[0].content = 'Changed';
    await saveCurrentProjectState(state);
    expect(rpc.mock.calls.map(([cmd]) => cmd)).toEqual(['save_message_batch', 'save_project_state']);
    expect(JSON.parse(String(calls('save_message_batch')[0].messagesJson))[0].content).toBe('Changed');
    rpc.mockClear();
    state.skillEnabledById.review = true;
    rpc.mockRejectedValueOnce(new Error('busy'));
    await saveCurrentProjectState(state);
    await saveCurrentProjectState(state);
    expect(calls('save_project_meta')).toHaveLength(2);
    expect(calls('save_project_state').at(-1)?.stateJson).toContain('"review":true');
    state.sessions[0].name = 'New name';
    rpc.mockClear();
    rpc.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('snapshot failed'));
    await saveCurrentProjectState(state);
    await saveCurrentProjectState(state);
    expect(rpc.mock.calls.map(([cmd]) => cmd)).toEqual(['save_session', 'save_project_state', 'save_project_state']);
  });

  it('refreshes compatibility on eviction and reopen and never skips a requested purge', async () => {
    const state = fixture('/evict');
    await saveCurrentProjectState(state);
    rpc.mockClear();
    const cold = { ...state, sessionMessages: {} };
    await saveCurrentProjectState(cold);
    expect(calls('save_project_state')).toHaveLength(1);
    expect(JSON.parse(String(calls('save_project_state')[0].stateJson)).sessionMessages).toEqual({});
    await saveCurrentProjectState(cold);
    await saveCurrentProjectState(cold, { purgeDeletedContent: true });
    expect(calls('save_project_state')).toHaveLength(2);
    expect(calls('save_project_state').at(-1)?.purgeDeletedContent).toBe(true);
    await saveCurrentProjectState(fixture('/evict'));
    expect(calls('save_project_state')).toHaveLength(3);
  });

  it('does not copy rejected changes into the fallback snapshot', async () => {
    const state = fixture('/conflict');
    rpc.mockRejectedValueOnce(new Error('session-history-conflict'));
    await saveCurrentProjectState(state, { purgeDeletedContent: true });
    expect(calls('save_project_state')).toHaveLength(0);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('Another process'));
    await saveCurrentProjectState(state);
    expect(calls('save_project_state')).toHaveLength(1);
    expect(calls('save_project_state')[0].purgeDeletedContent).toBe(true);
  });

  it('reports saved but pending cleanup and retries it in queue order', async () => {
    const state = fixture('/purge');
    await saveCurrentProjectState(state);
    rpc.mockClear();
    rpc.mockRejectedValueOnce(new Error('project-purge-pending: busy'));
    await saveCurrentProjectState(state, { purgeDeletedContent: true });
    expect(toast.warning).toHaveBeenCalledWith(expect.stringMatching(/saved.*cleanup/i));
    await saveCurrentProjectState(state);
    await saveCurrentProjectState(state);
    expect(calls('save_project_state').map((p) => p.purgeDeletedContent)).toEqual([true, true]);
  });
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

describe('turn startup and the compatibility snapshot', () => {
  it('only releases this turn after history and metadata, while exit and reopening still drain the queue', async () => {
    const state = fixture('/startup-durable');
    const path = state.workspacePath;
    const meta = gate();
    const legacy = gate();
    rpc.mockImplementation(async command => {
      if (command === 'save_project_meta') await meta.promise;
      if (command === 'save_project_state') await legacy.promise;
      return { revision: 'stored' };
    });
    const done = vi.fn();
    const ready = vi.fn();
    const saving = saveCurrentProjectState(state, { turnStartSessionId: 's' }).then(done);
    const turn = waitForPendingProjectStateSave(path, 'turn').then(ready);
    try {
      await vi.waitFor(() => expect(calls('save_project_meta')).not.toHaveLength(0));
      expect(ready).not.toHaveBeenCalled();
      meta.release();
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      expect(calls('save_project_state')).toHaveLength(1);
      const quit = waitForAllProjectStateSaves().then(done);
      const reopen = waitForPendingProjectStateSave(path).then(done);
      await waitForPendingProjectStateSave('/different-project');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(done).not.toHaveBeenCalled();
      legacy.release();
      await Promise.all([quit, reopen]);
      await saving;
      expect(done).toHaveBeenCalledTimes(3);
    } finally {
      meta.release();
      legacy.release();
      await Promise.all([saving, turn]);
    }
  });

  it('waits for a newer queued write and surfaces a late compatibility failure before retrying', async () => {
    const state = fixture('/late-compatibility');
    const legacy = gate();
    const latest = gate();
    rpc.mockImplementation(async command => {
      if (command === 'save_project_state') {
        if (calls(command).length === 1) {
          await legacy.promise;
          throw new Error('late compatibility failure');
        }
        await latest.promise;
      }
      return { revision: 'stored' };
    });
    const first = saveCurrentProjectState(state, { turnStartSessionId: 's' });
    const ready = vi.fn();
    const turn = waitForPendingProjectStateSave(state.workspacePath, 'turn').then(ready);
    const second = saveCurrentProjectState(state);
    try {
      await vi.waitFor(() => expect(calls('save_project_state')).toHaveLength(1));
      expect(ready).not.toHaveBeenCalled();
      legacy.release();
      await vi.waitFor(() => expect(calls('save_project_state')).toHaveLength(2));
      expect(ready).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('late compatibility failure'), expect.anything());
      expect(calls('save_message_batch')).toHaveLength(1);
    } finally {
      legacy.release();
      latest.release();
      await Promise.all([first, second, turn]);
    }
    expect(ready).toHaveBeenCalledOnce();
  });

  it.each(['purge', 'surface not committed', 'different session', 'ordinary save'])('keeps the full barrier for %s', async reason => {
    const state = fixture('/guard-' + reason);
    const legacy = gate();
    state._saveBaseline.purgePending = reason === 'purge';
    if (reason === 'surface not committed') vi.mocked(maintainContextSurface).mockResolvedValueOnce(false);
    rpc.mockImplementation(async command => {
      if (command === 'save_project_state') await legacy.promise;
      return { revision: 'stored' };
    });
    const saving = saveCurrentProjectState(state, {
      turnStartSessionId: reason === 'ordinary save' ? undefined : reason === 'different session' ? 'absent' : 's',
    });
    const ready = vi.fn();
    const turn = waitForPendingProjectStateSave(state.workspacePath, 'turn').then(ready);
    try {
      await vi.waitFor(() => expect(calls('save_project_state')).toHaveLength(1));
      expect(ready).not.toHaveBeenCalled();
    } finally {
      legacy.release();
      await Promise.all([saving, turn]);
    }
    expect(ready).toHaveBeenCalledOnce();
  });
});
