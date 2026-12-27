import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rememberLoadedMessageBatch, waitForAllProjectStateSaves } from '../utils/projectStorage';
import { saveCurrentProjectState } from './internals/projectSnapshot';
import { useAgentStore, type SessionMeta } from './agentStore';
import { ProjectSaveBaseline } from './internals/projectSaveBaseline';
import { useToastStore } from './toastStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const session: SessionMeta = {
  id: 'task', name: 'Task', model: 'fixture', provider: 'openai', createdAt: 1, updatedAt: 2, activeCharacterId: 'avatar',
};
const archived = { ...session, archivedAt: 3, archivedRevision: 'archive-1' };
const history = [{ id: 'turn', role: 'user' as const, content: 'Previous conversation', timestamp: 2 }];
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
let pathId = 0;

beforeEach(() => {
  useToastStore.getState().clearToasts();
  set({
    ...useAgentStore.getInitialState(), workspacePath: '/fixture/archive-' + ++pathId,
    _saveBaseline: new ProjectSaveBaseline(), archivedSessions: [archived],
  });
  rpc.mockReset().mockImplementation(async command => {
    if (command === 'save_message_batch') return { revision: 'saved' };
    if (command === 'load_session_messages') return { messagesJson: JSON.stringify(history), revision: 'original' };
    if (command === 'load_archived_sessions') return { sessionsJson: '[]' };
    return null;
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
  useToastStore.getState().clearToasts();
});

it.each(['archive_session', 'delete_session'])('keeps queued follow-ups paused after a rejected %s', async command => {
  const sending = vi.fn(async () => true);
  const running = command === 'archive_session';
  const messages = running ? history : [];
  set({
    sessions: [session], archivedSessions: [], activeSessionId: session.id, sendMessage: sending,
    loadingSessionId: running ? session.id : null, isLoading: running,
    messages, sessionMessages: { [session.id]: messages },
  });
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (name, ...args) => {
    if (name === command) throw new Error('busy');
    return fallback(name, ...args);
  });
  for (const item of ['one', 'two']) get().queueMessage(session.id, item, item, 'agent');
  if (running) get().archiveSession(session.id);
  else get().deleteSession(session.id);
  await waitForAllProjectStateSaves();
  get().selectSession(session.id);
  await tick();
  expect(sending).not.toHaveBeenCalled();
  expect(get().queuedMessages[session.id].map(item => [item.taskText, item.paused]))
    .toEqual([['one', true], ['two', true]]);
  get().setQueuePaused(session.id, false);
  await tick();
  expect(sending).toHaveBeenCalledOnce();
  expect(sending).toHaveBeenCalledWith('one', 'one', 'agent', undefined, undefined);
});

it.each(['archive_session', 'delete_session'])('restores the latest known usage after a delayed %s failure', async command => {
  const before = get().conversationStats;
  const confirmed = { ...before, primary: { ...before.primary, calls: 1, totalInput: 63, totalOutput: 12 } };
  set({
    sessions: [session], archivedSessions: [], activeSessionId: session.id, messages: history,
    sessionMessages: { [session.id]: history }, sessionConversationStats: { [session.id]: before },
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (name, ...args) => {
    if (name === command) { await gate; throw new Error('busy'); }
    return fallback(name, ...args);
  });
  const archive = command === 'archive_session';
  if (archive) get().archiveSession(session.id);
  else get().deleteSession(session.id);
  try {
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith(command, expect.anything()));
    // The previous turn can settle while the archive is still being saved.
    if (archive) set({ sessionConversationStats: { [session.id]: confirmed } });
    else expect(get().sessionConversationStats[session.id]).toBeUndefined();
  } finally {
    release();
  }
  await waitForAllProjectStateSaves();
  expect(get().sessions.map(item => item.id)).toEqual([session.id]);
  expect(get().sessionConversationStats[session.id]).toEqual(archive ? confirmed : before);
});

it('keeps an acknowledged restore visible when the session list fails and loads its history only on selection', async () => {
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (command, ...args) => {
    if (command === 'load_sessions') throw new Error('read busy');
    return fallback(command, ...args);
  });
  await get().restoreArchivedSession(session.id);
  await get().loadArchivedSessions();
  expect(get().archivedSessions).toEqual([]);
  expect(get().sessions).toHaveLength(1);
  expect(get().sessions[0]).toMatchObject({ id: session.id, activeCharacterId: 'avatar', archivedAt: null });
  expect(get().sessions[0].archivedRevision).toBeUndefined();
  expect(get().sessionMessages[session.id]).toBeUndefined();
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
  expect(useToastStore.getState().toasts.at(-1)?.variant).toBe('warning');
  get().selectSession(session.id);
  await vi.waitFor(() => expect(get().messages).toEqual(history));
  await waitForAllProjectStateSaves();
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
});

it('does not send a queued second restore once the first one has completed', async () => {
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (command, ...args) => {
    if (command === 'load_sessions') return { sessionsJson: JSON.stringify([session]) };
    return fallback(command, ...args);
  });
  await Promise.all([get().restoreArchivedSession(session.id), get().restoreArchivedSession(session.id)]);
  expect(rpc.mock.calls.filter(([command]) => command === 'restore_session')).toHaveLength(1);
  expect(get().sessions.map(item => item.id)).toEqual([session.id]);
});

it('does not restore a placeholder if the write itself failed', async () => {
  rpc.mockRejectedValueOnce(new Error('write busy'));
  await get().restoreArchivedSession(session.id);
  expect(get().archivedSessions).toEqual([archived]);
  expect(get().sessions).toEqual([]);
  expect(rpc).not.toHaveBeenCalledWith('load_sessions', expect.anything());
  expect(useToastStore.getState().toasts.at(-1)?.variant).toBe('error');
});

function rejectMissingArchive() {
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (name, ...args) => {
    if (name === 'archive_session') throw new Error('session-not-found');
    if (name === 'save_message_batch') throw new Error('session-history-conflict');
    return fallback(name, ...args);
  });
}

it('drops a stale sidebar entry without creating an archive or re-saving the deleted session', async () => {
  set({ sessions: [session], archivedSessions: [] });
  rejectMissingArchive();
  get().archiveSession(session.id);
  await waitForAllProjectStateSaves();
  expect(get().sessions).toEqual([]);
  expect(get().archivedSessions).toEqual([]);
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
  expect(useToastStore.getState().toasts.at(-1)?.variant).toBe('error');
});

it('retains recoverable text and requires a real revision check after a missing archive', async () => {
  set({ sessions: [session], archivedSessions: [], sessionMessages: { task: history } });
  rememberLoadedMessageBatch(get().workspacePath, session.id, history, 'known', session);
  rejectMissingArchive();
  get().archiveSession(session.id);
  await waitForAllProjectStateSaves();
  expect(get().archivedSessions).toEqual([]);
  expect(get().sessionMessages.task).toEqual(history);
  expect(get()._saveBaseline.writes.errors.getState().get(session.id)).toBe('history');
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
  await saveCurrentProjectState(get());
  expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
    expectedRevision: 'known', sessionId: session.id,
  }));
  expect(get()._saveBaseline.writes.mustKeep(session.id)).toBe(true);
});

it.each(['new', 'draft', 'loading', 'queue'])('does not abandon %s work on a missing archive', async mode => {
  set({
    sessions: [session], archivedSessions: [],
    sessionMessages: mode === 'new' ? { task: [] } : {},
    _sessionInputState: mode === 'draft' ? { task: { mode: 'agent', draft: 'unsent', files: [], images: [] } } : {},
    activeSessionId: mode === 'loading' ? session.id : null,
    sessionMessagesLoading: mode === 'loading',
  });
  if (mode === 'queue') get().queueMessage(session.id, 'queued', 'queued', 'agent');
  rejectMissingArchive();
  get().archiveSession(session.id);
  await waitForAllProjectStateSaves();
  expect(get().sessions.map(s => s.id)).toEqual([session.id]);
  expect(get().archivedSessions).toEqual([]);
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
  if (mode === 'draft') expect(get()._sessionInputState.task?.draft).toBe('unsent');
  if (mode === 'queue') expect(get().queuedMessages.task[0].paused).toBe(true);
});

it('lets a never-saved conversation be persisted on retry', async () => {
  set({ sessions: [session], archivedSessions: [], sessionMessages: { task: history } });
  rpc.mockRejectedValueOnce(new Error('session-not-found'));
  get().archiveSession(session.id);
  await waitForAllProjectStateSaves();
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.anything());
  expect(get()._saveBaseline.writes.mustKeep(session.id)).toBe(true);
  await saveCurrentProjectState(get());
  expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
    expectedRevision: null, sessionId: session.id, messagesJson: expect.stringContaining('Previous conversation'),
  }));
  expect(get()._saveBaseline.writes.mustKeep(session.id)).toBe(false);
});

it('does not restore local history into an already reopened workspace on a late archive rejection', async () => {
  const { workspacePath } = get();
  set({ sessions: [session], archivedSessions: [], sessionMessages: { task: history } });
  let fail!: () => void;
  rpc.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error('session-not-found'));
  }));
  get().archiveSession(session.id);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('archive_session', expect.anything()));
  get().closeWorkspace();
  set({ workspacePath, archivedSessions: [archived], _saveBaseline: new ProjectSaveBaseline() });
  fail();
  await waitForAllProjectStateSaves();
  expect(get().sessionMessages.task).toBeUndefined();
  expect(get().archivedSessions).toEqual([archived]);
  expect(get()._saveBaseline.writes.mustKeep(session.id)).toBe(false);
  expect(useToastStore.getState().toasts).toEqual([]);
});

it.each(['acknowledged', 'missing'])('refreshes the archive when another window has deleted the target (%s)', async mode => {
  if (mode === 'acknowledged') rpc.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ sessionsJson: '[]' });
  else rpc.mockRejectedValueOnce(new Error('session-not-found'));
  await get().restoreArchivedSession(session.id);
  expect(get().sessions).toEqual([]);
  expect(get().archivedSessions).toEqual([]);
  expect(useToastStore.getState().toasts.at(-1)?.variant).toBe('error');
});

it('does not add stale metadata after reopening the same workspace while a list read is pending', async () => {
  const workspacePath = get().workspacePath;
  let fail!: () => void;
  rpc.mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('read busy')); }));
  const pending = get().restoreArchivedSession(session.id);
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_sessions', { workspacePath }));
  get().closeWorkspace();
  const newer = { ...archived, name: 'Latest archive' };
  set({ workspacePath, archivedSessions: [newer] });
  fail();
  await pending;
  expect(get().sessions).toEqual([]);
  expect(get().archivedSessions).toEqual([newer]);
  expect(useToastStore.getState().toasts).toEqual([]);
});
