import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { sha256 } from '@codepapr/common';
import { saveCurrentProjectState } from './projectSnapshot';
import { readRestoreHistory } from './restoreHistory';
import { ProjectSaveBaseline } from './projectSaveBaseline';
import { readWorkspaceHistory } from './workspaceHistory';
import type { AgentState, PendingRestoreUndo } from './types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./contextSurfaceStore', () => ({ maintainContextSurface: vi.fn() }));
vi.mock('../toastStore', () => ({ toast: { error: vi.fn() } }));
const rpc = vi.mocked(invoke);
const calls = (name: string) => rpc.mock.calls.filter(([cmd]) => cmd === name).map(([, payload]) =>
  payload as Record<string, unknown>);
const pendingWrites = () => calls('save_project_meta').filter((payload) => payload.key === 'pending_restore_undos');
const entry: PendingRestoreUndo = {
  workspacePath: '/ws', sessionId: 'a', backupSha: null, filesRestored: false, removedCheckpoints: {},
  truncatedMessages: [{ id: 'u', role: 'user', content: '复原✓', timestamp: 1 }],
};

function fixture(path: string, stack: PendingRestoreUndo[] = []) {
  return {
    workspacePath: path, sessions: [{ id: 'a', name: 'n', provider: 'deepseek', model: 'm', createdAt: 1 }],
    activeSessionId: 'a', sessionMessages: { a: [] }, settings: { lang: 'en' }, skillEnabledById: {},
    sessionConversationStats: {}, projectDiagnosticsReport: null,
    _pendingRestoreUndos: stack, _saveBaseline: new ProjectSaveBaseline(),
  } as unknown as AgentState;
}

beforeEach(() => {
  rpc.mockReset().mockImplementation(async (cmd) => {
    if (cmd === 'save_message_batch') return { revision: 'updated' };
    return {};
  });
});

afterEach(() => { vi.restoreAllMocks(); });

describe('restore history persistence', () => {
  it('persists the undo stack atomically with the session, then avoids sending it on ordinary saves', async () => {
    const state = fixture('/ws', [entry]);
    await saveCurrentProjectState(state, { restoreSessionId: 'a' });
    expect(calls('save_message_batch')).toHaveLength(1);
    expect(calls('save_message_batch')[0]).toMatchObject({
      sessionId: 'a', messagesJson: '[]', restoreHistory: { expectedRevision: '', value: JSON.stringify([{ ...entry, scope: 'project' }]) },
    });
    await saveCurrentProjectState(state);
    await saveCurrentProjectState({ ...state, _pendingRestoreUndos: [...state._pendingRestoreUndos] });
    expect(calls('save_message_batch')).toHaveLength(1);
    expect(pendingWrites()).toHaveLength(0);
    await saveCurrentProjectState({ ...state, _pendingRestoreUndos: [] });
    expect(pendingWrites()).toEqual([{
      workspacePath: '/ws', key: 'pending_restore_undos', value: '[]', expectedRestoreRevision: sha256(JSON.stringify([{ ...entry, scope: 'project' }])),
    }]);
  });

  it('keeps a rejected change paired with its messages on the next ordinary save', async () => {
    const state = fixture('/recover', [{ ...entry, workspacePath: '/recover' }]);
    const original = rpc.getMockImplementation()!;
    let fail = true;
    rpc.mockImplementation(async (command, ...rest) => {
      if (command === 'save_message_batch' && fail) {
        fail = false;
        throw new Error('restore-history-conflict');
      }
      return original(command, ...rest);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await saveCurrentProjectState(state, { restoreSessionId: 'a' });
    expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('restore-history-conflict'));
    expect(pendingWrites()).toHaveLength(0);
    await saveCurrentProjectState(state);
    const saves = calls('save_message_batch');
    expect(saves).toHaveLength(2);
    expect(saves[0].restoreHistory).toBeDefined();
    expect(saves[1]).toEqual(saves[0]);
    expect(pendingWrites()).toHaveLength(0);
  });

  it('preserves the exact revision of loaded metadata and validates records before showing undo', async () => {
    const raw = JSON.stringify([null, entry, { ...entry, truncatedMessages: [null] }], null, 2);
    rpc.mockImplementation(async (cmd) => {
      if (cmd === 'load_sessions') return { sessionsJson: JSON.stringify(fixture('/ws').sessions) };
      if (cmd === 'load_all_project_meta') return { metaJson: JSON.stringify({ pending_restore_undos: raw }) };
      if (cmd === 'aggregate_session_runtime') return { runtimeJson: '{}' };
      return {};
    });
    const { history } = await readWorkspaceHistory('/ws');
    expect(history._pendingRestoreUndos).toEqual([entry]);
    expect(history._saveBaseline.restore.prepare(history._pendingRestoreUndos)).toBeNull();
    expect(history._saveBaseline.restore.prepare([])?.update.expectedRevision).toBe(sha256(raw));
    expect(readRestoreHistory([{ ...entry, workspacePath: '/else' }, { ...entry, sessionId: 'missing' }],
      '/ws', new Set(['a']))).toEqual([]);
  });

  it('filters invalid children and strips old image data without changing the loaded revision', () => {
    const message = entry.truncatedMessages[0];
    const image = { path: 'keep.png', mediaType: 'image/png', data: 'EXAMPLE_IMAGE_PAYLOAD' };
    const output = JSON.stringify({ __images: [image] });
    const data = [
      { ...entry, truncatedMessages: [{ ...message, images: [null] }] },
      { ...entry, truncatedMessages: [{ ...message, toolInvocations: [null] }] },
      { ...entry, truncatedMessages: [{ ...message, toolInvocations: [{ subagentToolInvocations: [null] }] }] },
      { ...entry, truncatedMessages: [{ ...message, images: [image], toolInvocations: [{ output }] }] },
    ];
    const raw = JSON.stringify(data);
    const stack = readRestoreHistory(data, '/ws', new Set(['a']));
    expect(stack).toHaveLength(1);
    const baseline = new ProjectSaveBaseline(stack, raw);
    expect(baseline.restore.prepare(stack)).toBeNull();
    const pending = baseline.restore.prepare([...stack, entry])!;
    expect(pending.update.expectedRevision).toBe(sha256(raw));
    expect(pending.update.value).toContain('keep.png');
    expect(pending.update.value).not.toContain(image.data);
  });

  it('migrates only the local legacy root and clears the hidden tail on an explicit session clear', async () => {
    const moved = '/new 路径';
    const unrelated = { ...entry, workspacePath: '/other' };
    const raw = JSON.stringify([entry, unrelated]);
    rpc.mockImplementation(async (cmd) => {
      if (cmd === 'load_sessions') return { sessionsJson: JSON.stringify(fixture(moved).sessions) };
      if (cmd === 'load_all_project_meta') return {
        metaJson: JSON.stringify({ pending_restore_undos: raw }), restoreWorkspacePath: '/ws',
      };
      if (cmd === 'aggregate_session_runtime') return { runtimeJson: '{}' };
      if (cmd === 'save_message_batch') return { revision: 'cleared' };
      return {};
    });
    const { history } = await readWorkspaceHistory(moved);
    expect(history._pendingRestoreUndos).toEqual([{ ...entry, workspacePath: moved }]);
    const state = { ...fixture(moved), ...history } as AgentState;
    await saveCurrentProjectState(state);
    const stored = pendingWrites()[0];
    expect(stored.expectedRestoreRevision).toBe(sha256(raw));
    expect(JSON.parse(stored.value as string)).toEqual([
      unrelated, { ...entry, workspacePath: moved, scope: 'project' },
    ]);
    await saveCurrentProjectState({ ...state, _pendingRestoreUndos: [], sessionMessages: { a: [] } }, {
      purgeDeletedContent: true, restoreSessionId: 'a', clearedSessionId: 'a',
    });
    expect(calls('save_message_batch').at(-1)?.restoreHistory).toEqual({
      value: '[]', expectedRevision: sha256(stored.value as string),
    });
  });

  it('uses the same Unicode revision as the stdio server', () => {
    expect(sha256('[{"sessionId":"a","truncatedMessages":[{"id":"u","content":"复原✓"}]}]')).toBe('4ce27419875176c877ee25d2482bb353b589dd526c9ffe03c636b13a583764bb');
  });
});
