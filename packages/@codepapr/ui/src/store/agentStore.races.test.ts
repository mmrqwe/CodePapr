import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { getTodoListContext, openTodoCreationWindow, setTodoListContext } from '../tools/todoListRegistry';
import { registerTodoListTools } from '../tools/todoListTool';
import { runProjectDiagnostics } from '../utils/projectDiagnostics';
import { waitForAllProjectStateSaves, waitForPendingProjectStateSave } from '../utils/projectStorage';
import { saveCheckpointRecord } from '../utils/snapshot';
import { saveCurrentProjectState } from './internals/projectSnapshot';
import { flushPendingConversationState, useAgentStore, type UIMessage } from './agentStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../utils/projectDiagnostics', async (original) => ({
  ...await original<typeof import('../utils/projectDiagnostics')>(),
  runProjectDiagnostics: vi.fn(),
}));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const path = '/ws/first';
const session = (id: string) => ({ id, name: id, provider: 'deepseek' as const, model: 'm', createdAt: 1, updatedAt: 1 });
const message = (id: string): UIMessage => ({ id, role: 'user', content: id, timestamp: 1 });
const history = (id: string) => ({ messagesJson: JSON.stringify([message(id)]), revision: id });
const finishTurn = () => set({ isLoading: false, loadingSessionId: null });
const startTurn = () => set({ isLoading: true, loadingSessionId: 'a' });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const rpc = vi.mocked(invoke);

function confirmedReset() {
  const checkpoint = get()._messageCheckpoints.tail;
  const targetSha = checkpoint?.sessionId === 'a' ? checkpoint.sha : null;
  return get().resetToMessage('tail', { sessionId: 'a', targetSha, workspaceState: 'disk-preview' });
}
function confirmedUndo() {
  const entry = get()._pendingRestoreUndos.at(-1)!;
  return get().undoConversationReset({ entry, workspaceState: 'undo-preview' });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { resolve, promise };
}

beforeEach(() => {
  rpc.mockReset();
  rpc.mockImplementation(async (command) => {
    if (command === 'save_message_batch') return { revision: 'saved' };
    if (command === 'delete_session') return { restoreRevision: '' };
    if (command === 'list_workspace_files') return { entries: [] };
    if (command === 'load_session_messages') return history('prefix');
    if (command === 'restore_execute') return { ok: true, filesRestored: 1, backupSha: 'backup' };
    return null;
  });
  const messages = [message('prefix'), message('tail')];
  set({
    ...useAgentStore.getInitialState(),
    workspacePath: path,
    sessions: [session('a'), session('b')],
    activeSessionId: 'a',
    messages,
    sessionMessages: { a: messages },
    _messageCheckpoints: { tail: { sessionId: 'a', sha: 'target' } },
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

async function createTodo() {
  const registry = new ToolRegistry();
  registerTodoListTools(registry, 'a');
  openTodoCreationWindow('a', 'first');
  await registry.execute('todo', {
    tasks: [{ id: 'work', title: 'Work', description: 'Finish task' }],
    updates: [],
  });
  return getTodoListContext('a');
}

describe('工作区与应用退出前的落盘', () => {
  it('立即关闭时取走防抖清单，只保存旧项目一次', async () => {
    const todo = await createTodo();
    expect(todo?.goal).toBe('first');
    get().closeWorkspace();
    set({ workspacePath: '/ws/second' });
    await flushPendingConversationState();
    await waitForAllProjectStateSaves();
    expect(rpc.mock.calls.filter(([cmd]) => cmd === 'save_project_state')).toHaveLength(1);
    expect(rpc).toHaveBeenCalledWith('save_project_meta', {
      workspacePath: path, key: 'session_todo_lists', value: JSON.stringify({ a: todo }),
    });
  });

  it('仅保存正在输出且历史完整的回合', async () => {
    await flushPendingConversationState();
    startTurn();
    set({ _messageLoadFailedSessions: { a: true } });
    await flushPendingConversationState();
    expect(rpc).not.toHaveBeenCalledWith('save_project_state', expect.anything());
    set({ _messageLoadFailedSessions: {} });
    await flushPendingConversationState();
    finishTurn();
    expect(rpc).toHaveBeenCalledWith('save_project_state', expect.objectContaining({ workspacePath: path }));
  });

  it('退出时也等待保存回滚点的任务', async () => {
    const pending = deferred<void>();
    rpc.mockImplementationOnce(() => pending.promise);
    const record = saveCheckpointRecord(path, 'a', 'tail', 'target', 'label', 1);
    const done = vi.fn();
    const flushing = waitForAllProjectStateSaves().then(done);
    await flush();
    const settledBeforeSave = done.mock.calls.length;
    pending.resolve();
    await Promise.all([record, flushing]);
    expect(settledBeforeSave).toBe(0);
    expect(done).toHaveBeenCalledOnce();
  });
});

describe('排队与本地命令', () => {
  it('每个排队回合先发出结束事件再返回时，仍按顺序消化整条队列', async () => {
    const send = vi.fn(async (_input: string) => {
      startTurn();
      await Promise.resolve();
      finishTurn();
      return true;
    });
    set({ sendMessage: send });
    startTurn();
    for (const task of ['one', 'two', 'three']) get().queueMessage('a', task, task, 'agent');
    finishTurn();
    await flush();
    expect(send.mock.calls.map(([task]) => task)).toEqual(['one', 'two', 'three']);
    expect(get().queuedMessages).toEqual({});
  });

  it('发送被拒绝后不能把已经删除的队列复活', async () => {
    const pending = deferred<boolean>();
    const send = vi.fn(() => pending.promise);
    set({ sendMessage: send });
    startTurn();
    get().queueMessage('a', 'task', 'task', 'agent');
    finishTurn();
    await flush();
    expect(send).toHaveBeenCalledOnce();
    get().deleteSession('a');
    pending.resolve(false);
    await flush();
    expect(get().queuedMessages).toEqual({});
  });

  it.each(['/help', '/commands'])('%s 不得结束正在进行的回合', async (command) => {
    startTurn();
    expect(await get().sendMessage(command)).toBe(true);
    expect(get()).toMatchObject({ isLoading: true, loadingSessionId: 'a' });
  });
});

describe('会话历史与撤销', () => {
  it('文件恢复成功但撤销栈未保存时明确提示，只重试保存记录', async () => {
    get().rememberFileRecovery(path, 'c'.repeat(40));
    await waitForAllProjectStateSaves();
    const baseline = get()._saveBaseline;
    const revision = baseline.restore.expectedRevision;
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    const original = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (cmd, ...args) => {
      if (cmd === 'save_project_meta' && (args[0] as { key: string }).key === 'pending_restore_undos') {
        throw new Error('disk busy');
      }
      return original(cmd, ...args);
    });
    expect(await confirmedUndo()).toEqual({ ok: true, unsaved: true });
    expect(get()._pendingRestoreUndos).toEqual([]);
    expect(baseline.hasUndoError).toBe(true);
    expect(baseline.restore.expectedRevision).toEqual(revision);
    rpc.mockClear().mockImplementation(original);
    await baseline.retryMetadata(path);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('save_project_meta', {
      key: 'pending_restore_undos', workspacePath: path, retry: { value: '[]', expectedRevision: revision },
    });
    expect(baseline.hasUndoError).toBe(false);
    expect(baseline.restore.expectedRevision).not.toEqual(revision);
  });

  it('文件恢复和会话写入之间不会短暂解除忙碌状态', async () => {
    const changes: boolean[] = [];
    const unsubscribe = useAgentStore.subscribe((state, prev) => {
      if (state._restoringConversation !== prev._restoringConversation) changes.push(state._restoringConversation);
    });
    try {
      expect(await confirmedReset()).toMatchObject({ ok: true });
      expect(changes).toEqual([true, false]);
      expect(await confirmedUndo()).toMatchObject({ ok: true });
      expect(changes).toEqual([true, false, true, false]);
    } finally {
      unsubscribe();
    }
  });

  it('拒绝未经预览的文件重置和撤销，保留撤销栈与对话', async () => {
    expect(await get().resetToMessage('tail')).toEqual({ ok: false, reason: 'preview-changed' });
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
    expect((await confirmedReset()).ok).toBe(true);
    const entry = get()._pendingRestoreUndos.at(-1)!;
    expect(await get().undoConversationReset({ entry })).toEqual({ ok: false, message: 'preview-changed' });
    await get().sendMessage('/undo');
    expect(get()._pendingRestoreUndos.at(-1)).toBe(entry);
    expect(get().messages.map(message => message.id)).not.toContain('tail');
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  });

  it('中断时保留对话、真实恢复点和上一次撤销，不把路径里的错误码当成重试信号', async () => {
    const before = get().messages;
    const sha = 'c'.repeat(40);
    const partial = 'SNAPSHOT_RESTORE_PARTIAL: ' + sha + ': disk changed during restore';
    const baseline = get().workspaceMutationVersion;
    rpc.mockImplementationOnce(async () => ({ ok: false, backupSha: sha, error: partial }));
    expect(await confirmedReset()).toMatchObject({ ok: false, reason: 'git-failed' });
    await waitForAllProjectStateSaves();
    expect(get().messages).toBe(before);
    await vi.waitFor(() => expect(get().workspaceMutationVersion).toBeGreaterThan(baseline));
    const entry = get()._pendingRestoreUndos.at(-1);
    expect(entry).toMatchObject({ workspacePath: path, interrupted: true, sessionId: null, backupSha: sha });
    expect(rpc).toHaveBeenCalledWith('save_project_meta', expect.objectContaining({
      key: 'pending_restore_undos', value: JSON.stringify([{ ...entry, scope: 'project' }]),
    }));
    rpc.mockClear().mockRejectedValueOnce(new Error('Failed to restore SNAPSHOT_BACKUP_CHANGED.txt'));
    expect((await confirmedUndo()).ok).toBe(false);
    expect(get()._pendingRestoreUndos.at(-1)).toBe(entry);
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());

    const newer = 'd'.repeat(40);
    rpc.mockRejectedValueOnce(new Error('RPC error [-32000]: SNAPSHOT_RESTORE_PARTIAL: ' + newer + ': locked'));
    expect((await confirmedUndo()).ok).toBe(false);
    await waitForAllProjectStateSaves();
    expect(get()._pendingRestoreUndos.map(x => x.backupSha)).toEqual([sha, newer]);
    expect((await confirmedUndo()).ok).toBe(true);
    expect(get()._pendingRestoreUndos.at(-1)).toBe(entry);
    expect(get().messages).toBe(before);
  });

  it('不为上一个工作区迟到的部分失败插入撤销记录', async () => {
    const response = deferred<unknown>();
    rpc.mockImplementationOnce(() => response.promise);
    const pending = confirmedReset();
    get().closeWorkspace();
    set({ workspacePath: path });
    response.resolve({ ok: false, error: 'SNAPSHOT_RESTORE_PARTIAL: ' + 'a'.repeat(40) + ': newer' });
    expect((await pending).ok).toBe(false);
    expect(get()._pendingRestoreUndos).toEqual([]);
  });

  it('撤销响应丢失时不再发起第二次文件恢复', async () => {
    await confirmedReset();
    rpc.mockClear().mockImplementation(async (cmd) => {
      if (cmd === 'restore_undo') throw new Error('host disconnected');
      if (cmd === 'restore_execute') return { ok: true };
      return null;
    });
    expect(await confirmedUndo()).toEqual({ ok: false, message: 'host disconnected' });
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
    expect(get()._pendingRestoreUndos).toHaveLength(1);
  });

  it('连续重置覆盖共享引用时仍可按记录的 SHA 撤销', async () => {
    await confirmedReset();
    rpc.mockClear().mockImplementation(async (cmd) => {
      if (cmd === 'restore_undo') throw new Error('SNAPSHOT_BACKUP_CHANGED: backup overwritten');
      if (cmd === 'restore_execute') return { ok: true };
      if (cmd === 'save_message_batch') return { revision: 'undo-stored' };
      return null;
    });
    expect(await confirmedUndo()).toEqual({ ok: true });
    expect(rpc).toHaveBeenCalledWith('restore_execute', { workspacePath: path, targetSha: 'backup', expectedWorkspaceState: 'undo-preview' });
    expect(get().messages.map((msg) => msg.id)).toEqual(['prefix', 'tail']);
  });

  it('撤销后没有收到落盘确认时仍保留消息并提示本地变更', async () => {
    await confirmedReset();
    rpc.mockClear().mockResolvedValue(null);
    expect(await confirmedUndo()).toEqual({ ok: true, unsaved: true });
    expect(get().messages.map((msg) => msg.id)).toEqual(['prefix', 'tail']);
    expect(get()._pendingRestoreUndos).toEqual([]);
    expect(rpc).not.toHaveBeenCalledWith('save_project_state', expect.anything());
  });

  it('撤销不覆盖之后生成的同 ID 锚点，不插入重复历史', async () => {
    await confirmedReset();
    const latest = { sessionId: 'b', sha: 'recent' };
    const pending = get()._pendingRestoreUndos.at(-1)!;
    set({
      _messageCheckpoints: { tail: latest },
      _pendingRestoreUndos: [{ ...pending, truncatedMessages: [...pending.truncatedMessages, message('tail')] }],
    });
    expect((await confirmedUndo()).ok).toBe(true);
    expect(get().messages.map((item) => item.id)).toEqual(['prefix', 'tail']);
    expect(get()._messageCheckpoints.tail).toEqual(latest);
  });

  it('同名消息的锚点只能回退所属会话的文件', async () => {
    const otherAnchor = { sessionId: 'b', sha: 'another-session' };
    set({ _messageCheckpoints: { tail: otherAnchor } });
    expect(await confirmedReset()).toMatchObject({ ok: true, codeReset: 'none' });
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
    expect(get()._messageCheckpoints.tail).toEqual(otherAnchor);
  });

  it('等待历史回填时不允许截断现有的部分消息', async () => {
    set({ sessionMessagesLoading: true });
    expect((await confirmedReset()).ok).toBe(false);
    expect(get().messages.map((m) => m.id)).toEqual(['prefix', 'tail']);
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
  });

  it('锚点在确认前发生变化时保留消息和工作区', async () => {
    const previous = get().messages;
    const preview = { sessionId: 'a', targetSha: 'old', workspaceState: 'before' };
    expect((await get().resetToMessage('tail', preview)).ok).toBe(false);
    expect(get().messages).toBe(previous);
    expect(rpc).not.toHaveBeenCalledWith('restore_execute', expect.anything());
  });
  it('会话重置移除原计划，撤销恢复计划', async () => {
    const todo = await createTodo();
    expect((await confirmedReset()).ok).toBe(true);
    expect(getTodoListContext('a')).toBeFalsy();
    expect((await confirmedUndo()).ok).toBe(true);
    expect(getTodoListContext('a')).toEqual(todo);
  });

  it('同一会话先后加载两次时，迟到的旧结果不能覆盖已加载的历史', async () => {
    const first = deferred<ReturnType<typeof history>>();
    const fallback = rpc.getMockImplementation()!;
    let reads = 0;
    rpc.mockImplementation(async (command, ...rest) => {
      if (command === 'load_session_messages') return ++reads === 1 ? first.promise : history('new');
      return fallback(command, ...rest);
    });
    get().selectSession('b');
    await flush();
    get().selectSession('a');
    get().selectSession('b');
    await flush();
    expect(get().messages).toEqual([message('new')]);
    first.resolve(history('old'));
    await flush();
    expect(get().messages).toEqual([message('new')]);
    expect(get().sessionMessages.b).toEqual([message('new')]);
  });

  it.each([true, false])('切走再返回时丢弃第一次读取的图片，不再为旧请求翻页（有缓存 %s）', async cached => {
    const images = ['a', 'b'].map(name => ({
      mediaType: 'image/png', data: '', path: '.CodePapr/chat-images/' + name + '.png',
    }));
    const messages = [{ ...message('photo'), images }];
    if (cached) set({ sessionMessages: { ...get().sessionMessages, b: messages } });
    const fallback = rpc.getMockImplementation()!;
    const started = deferred<void>();
    const old = deferred<unknown>();
    let reads = 0;
    rpc.mockImplementation(async (command, ...rest) => {
      if (command === 'load_session_messages') return { messagesJson: JSON.stringify(messages), revision: 'fresh' };
      if (command !== 'load_chat_images') return fallback(command, ...rest);
      if (++reads === 1) {
        started.resolve();
        return old.promise;
      }
      return { images: [{ ...images[1], data: 'NEW' }] };
    });
    get().selectSession('b');
    await started.promise;
    get().selectSession('a');
    get().selectSession('b');
    await vi.waitFor(() => expect(get().messages[0]?.images?.[1]?.data).toBe('NEW'));
    old.resolve({ images: [{ ...images[0], data: 'OLD' }], nextIndex: 1 });
    await flush();
    expect(reads).toBe(2);
    expect(get().messages[0].images?.map(image => image.data)).toEqual(['', 'NEW']);
    expect(get().sessionMessages.b).toBe(get().messages);
  });

  it('加载历史时不能把排队的输入发给尚未就绪的会话', async () => {
    const pending = deferred<ReturnType<typeof history>>();
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...rest) =>
      command === 'load_session_messages' ? pending.promise : fallback(command, ...rest));
    const send = vi.fn(async () => true);
    set({ sendMessage: send });
    get().queueMessage('b', 'task', 'task', 'agent');
    get().selectSession('b');
    await flush();
    const sentBeforeLoad = send.mock.calls.length;
    pending.resolve(history('new'));
    await flush();
    expect(sentBeforeLoad).toBe(0);
    expect(send).toHaveBeenCalledOnce();
  });

  it('撤销前先加载已从缓存淘汰的会话，保留历史前缀和另一个会话的视图', async () => {
    expect((await confirmedReset()).ok).toBe(true);
    await waitForPendingProjectStateSave(path);
    const other = [message('other')];
    set({ activeSessionId: 'b', messages: other, sessionMessages: { b: other } });
    const result = await confirmedUndo();
    await waitForPendingProjectStateSave(path);
    expect(result).toEqual({ ok: true });
    expect(get().sessionMessages.a).toEqual([message('prefix'), message('tail')]);
    expect(get().messages).toBe(other);
    expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
      sessionId: 'a', expectedRevision: 'prefix',
    }));
  });

  it('会话前缀读取失败时保留撤销机会，且不恢复代码', async () => {
    await confirmedReset();
    await waitForPendingProjectStateSave(path);
    set({ messages: [], sessionMessages: { a: [] }, _messageLoadFailedSessions: { a: true } });
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...rest) => {
      if (command === 'load_session_messages') throw new Error('database busy');
      return fallback(command, ...rest);
    });
    expect((await confirmedUndo()).ok).toBe(false);
    expect(get()._pendingRestoreUndos).toHaveLength(1);
    expect(rpc).not.toHaveBeenCalledWith('restore_undo', expect.anything());
  });
});

describe('归档与删除', () => {
  it.each(['archive_session', 'delete_session'])('%s 写入失败恢复原会话的待发输入、历史与撤销顺序，不夺走新会话', async (command) => {
    const todo = await createTodo();
    const stats = { ...get().conversationStats, runtimeMs: 700 };
    const pending = (sessionId: string) => ({
      sessionId, workspacePath: path, backupSha: null, filesRestored: false,
      removedCheckpoints: {}, truncatedMessages: [message(`undo-${sessionId}`)],
    });
    const older = pending('b');
    const target = pending('a');
    const newer = pending('b');
    set({
      sessionConversationStats: { a: stats },
      sessionMessages: { ...get().sessionMessages, b: [message('other')] },
      _pendingRestoreUndos: [older, target],
      _sessionInputState: { a: { mode: 'agent', draft: 'unsent', images: [], files: [] } },
    });
    get().queueMessage('a', 'queued', 'queued', 'agent');
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (cmd, ...args) => {
      if (command === cmd) throw new Error('busy');
      return fallback(cmd, ...args);
    });
    if (command === 'archive_session') get().archiveSession('a');
    else get().deleteSession('a');
    get().selectSession('b');
    set({ _pendingRestoreUndos: [older, newer] });
    await waitForPendingProjectStateSave(path);
    expect(get().activeSessionId).toBe('b');
    expect(get().messages.map((m) => m.id)).toEqual(['other']);
    expect(get().sessions.filter((s) => s.id === 'a')).toHaveLength(1);
    expect(get()._pendingRestoreUndos).toEqual([older, target, newer]);
    expect(get()._sessionInputState.a?.draft).toBe('unsent');
    expect(get().queuedMessages.a?.[0].taskText).toBe('queued');
    expect(get().sessionMessages.a.map((m) => m.id)).toEqual(['prefix', 'tail']);
    expect(get().sessionConversationStats.a).toEqual(stats);
    expect(get()._messageCheckpoints.tail?.sha).toBe('target');
    expect(getTodoListContext('a')).toEqual(todo);
  });

  it('删除操作使用先前已入队的写入结果，同时去除所属撤销条目', async () => {
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (cmd, ...args) => {
      if (cmd === 'delete_session') return { restoreRevision: 'cleared' };
      return fallback(cmd, ...args);
    });
    const state = get();
    const pending = saveCurrentProjectState(state);
    get().deleteSession('a');
    await pending;
    await waitForPendingProjectStateSave(path);
    expect(rpc).toHaveBeenCalledWith('delete_session', {
      workspacePath: path, sessionId: 'a',
      guard: {
        createdAt: 1, archived: false, expectedRevision: 'saved',
        expectedRestoreRevision: expect.any(String),
      },
    });
    expect(get()._saveBaseline.restore.expectedRevision).toBe('cleared');
  });

  it('归档列表中的版本用于删除，不能被更早的侧栏会话版本取代', async () => {
    const archived = { ...session('a'), archivedAt: 100, archivedRevision: 'archive-v2' };
    set({ sessions: [session('b')], activeSessionId: 'b', archivedSessions: [archived] });
    get().deleteArchivedSession('a');
    await waitForPendingProjectStateSave(path);
    expect(rpc).toHaveBeenCalledWith('delete_session', {
      workspacePath: path, sessionId: 'a',
      guard: expect.objectContaining({ createdAt: 1, archived: true, expectedRevision: 'archive-v2' }),
    });
  });

  it('永久删除归档会话失败，仅恢复归档条目和原统计', async () => {
    const archived = { ...session('gone'), archivedAt: 1000 };
    const stats = { ...get().conversationStats, runtimeMs: 500 };
    set({ archivedSessions: [archived], sessionConversationStats: { gone: stats } });
    rpc.mockRejectedValueOnce(new Error('busy'));
    get().deleteArchivedSession('gone');
    await waitForPendingProjectStateSave(path);
    expect(get().archivedSessions).toEqual([archived]);
    expect(get().sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(get().sessionConversationStats.gone).toEqual(stats);
  });

  it('删除请求迟到的失败不得向重新打开的同路径工作区回填旧会话', async () => {
    const waiting = deferred<void>();
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (cmd, ...args) => {
      if (cmd !== 'delete_session') return fallback(cmd, ...args);
      await waiting.promise;
      throw new Error('busy');
    });
    get().deleteSession('a');
    get().closeWorkspace();
    set({ workspacePath: path, sessions: [session('current')] });
    waiting.resolve();
    await waitForPendingProjectStateSave(path);
    expect(get().sessions.map((s) => s.id)).toEqual(['current']);
    expect(get().sessionMessages.a).toBeUndefined();
  });

  it('归档先保存仍在输出的历史，恢复后保留回退点、清单及会话统计', async () => {
    const todo = await createTodo();
    const stats = { ...get().conversationStats, runtimeMs: 500 };
    const partial = [message('archive-while-streaming')];
    set({ sessionConversationStats: { a: stats }, sessionMessages: { a: partial }, messages: partial });
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'load_sessions') return { sessionsJson: JSON.stringify([session('a')]) };
      if (command === 'load_all_project_meta') return { metaJson: '{}' };
      return fallback(command, ...args);
    });
    startTurn();
    get().archiveSession('a');
    await waitForPendingProjectStateSave(path);
    const order = rpc.mock.calls.map(([cmd]) => cmd);
    expect(order.indexOf('save_message_batch')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('save_message_batch')).toBeLessThan(order.indexOf('archive_session'));
    const saved = rpc.mock.calls.filter(([cmd, args]) => cmd === 'save_project_meta' && 'key' in (args ?? {})
      && (args as { key: string }).key === 'session_todo_lists');
    expect(saved.at(-1)?.[1]).toMatchObject({ value: JSON.stringify({ a: todo }) });
    await get().restoreArchivedSession('a');
    expect(get().sessions.some(({ id }) => id === 'a')).toBe(true);
    expect(get()._messageCheckpoints.tail).toEqual({ sessionId: 'a', sha: 'target' });
    expect(get().sessionConversationStats.a).toEqual(stats);
    expect(getTodoListContext('a')).toEqual(todo);
  });

  it('没有旧统计的会话归档后仍持久化清单，永久删除时才移除', async () => {
    const todo = await createTodo();
    const savedTodos = () => rpc.mock.calls.filter(([cmd, args]) => cmd === 'save_project_meta'
      && (args as { key?: string })?.key === 'session_todo_lists').at(-1)?.[1];
    set({ sessionConversationStats: {} });
    get().archiveSession('a');
    await waitForPendingProjectStateSave(path);
    expect(savedTodos()).toMatchObject({ value: JSON.stringify({ a: todo }) });
    get().deleteArchivedSession('a');
    await waitForPendingProjectStateSave(path);
    expect(savedTodos()).toMatchObject({ value: '{}' });
  });

  it('归档失败时会话留在列表中，不能被误当作已归档', async () => {
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'archive_session') throw new Error('busy');
      return fallback(command, ...args);
    });
    get().archiveSession('a');
    await waitForPendingProjectStateSave(path);
    expect(get().sessions.some(({ id }) => id === 'a')).toBe(true);
    expect(get().archivedSessions).toEqual([]);
    expect(get().sessionMessages.a?.map(({ id }) => id)).toEqual(['prefix', 'tail']);
  });

  it('删除已归档会话时，迟到的旧列表不能将其复活', async () => {
    const waiting = deferred<{ sessionsJson: string }>();
    set({ archivedSessions: [session('gone')] });
    rpc.mockImplementationOnce(() => waiting.promise);
    const pending = get().loadArchivedSessions();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_archived_sessions', { workspacePath: path }));
    get().deleteArchivedSession('gone');
    waiting.resolve({ sessionsJson: JSON.stringify([session('gone')]) });
    await pending;
    expect(get().archivedSessions).toEqual([]);
  });

  it('恢复期间永久删除，较早的恢复不能把会话重新加回侧栏', async () => {
    const waiting = deferred<void>();
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'restore_session') return waiting.promise;
      if (command === 'load_sessions') return { sessionsJson: JSON.stringify([session('gone')]) };
      return fallback(command, ...args);
    });
    set({ archivedSessions: [session('gone')] });
    const restoring = get().restoreArchivedSession('gone');
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('restore_session', { workspacePath: path, sessionId: 'gone' }));
    get().deleteArchivedSession('gone');
    waiting.resolve();
    await restoring;
    await waitForPendingProjectStateSave(path);
    expect(get().sessions.map(({ id }) => id)).toEqual(['a', 'b']);
    expect(get().archivedSessions).toEqual([]);
  });
});

describe('跨工作区异步结果', () => {
  it('加载旧检查点时收到的新锚点及递增序号不会丢失', async () => {
    const waiting = deferred<unknown[]>();
    rpc.mockImplementation(async (command) => {
      if (command === 'snapshot_ensure') return { ready: true };
      if (command === 'snapshot_list') return [];
      if (command === 'load_checkpoint_records') return waiting.promise;
      return null;
    });
    const preparing = get()._ensureWorkspaceGitReady(path);
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_checkpoint_records', expect.anything()));
    const recent = { sessionId: 'a', sha: 'latest' };
    set({ _messageCheckpoints: { recent }, _checkpointSeq: 20 });
    waiting.resolve([{ messageId: 'first', sessionId: 'a', sha: 'before', label: 'checkpoint #5' }]);
    await preparing;
    expect(get()._messageCheckpoints).toEqual({ first: { sessionId: 'a', sha: 'before' }, recent });
    expect(get()._checkpointSeq).toBe(20);
  });

  it.each(['load_sessions', 'load_all_project_meta'])('%s 失败时不拿兼容快照覆盖数据库', async (step) => {
    rpc.mockImplementation(async (command) => {
      if (command === step) throw new Error('database busy');
      if (command === 'load_sessions') return { sessionsJson: JSON.stringify([session('a')]) };
      if (command === 'load_project_state') return { stateJson: null };
      return null;
    });
    await expect(get().openWorkspace('/ws/busy')).rejects.toThrow('database busy');
    expect(get().workspacePath).toBe(path);
    expect(rpc).not.toHaveBeenCalledWith('load_project_state', expect.anything());
    expect(rpc).not.toHaveBeenCalledWith('note_recent_workspace', expect.anything());
  });

  it.each(['load_sessions', 'load_all_project_meta'])('%s 返回错误结构时不按空表处理', async (step) => {
    rpc.mockImplementation(async (command) => {
      if (command === 'load_sessions') return { sessionsJson: step === command ? 'null' : '[]' };
      if (command === 'load_all_project_meta') return { metaJson: '[]' };
      return null;
    });
    await expect(get().openWorkspace('/ws/bad-data')).rejects.toThrow('Invalid project');
    expect(get().workspacePath).toBe(path);
    expect(rpc).not.toHaveBeenCalledWith('load_project_state', expect.anything());
  });

  it('新表确实为空时从旧快照迁移，避免丢失未选中会话的完整历史', async () => {
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'load_sessions') return { sessionsJson: '[]' };
      if (command === 'load_all_project_meta') return { metaJson: '{}' };
      if (command === 'load_project_state') return { stateJson: JSON.stringify({
        sessions: [session('a'), session('b')], activeSessionId: 'a',
        sessionMessages: { a: [message('first')], b: [message('second')] },
      }) };
      if (command === 'aggregate_session_runtime') return { runtimeJson: '{}' };
      return fallback(command, ...args);
    });
    await get().openWorkspace('/ws/legacy');
    await waitForPendingProjectStateSave('/ws/legacy');
    expect(Object.keys(get().sessionMessages)).toEqual(['a']);
    expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
      workspacePath: '/ws/legacy', sessionId: 'b', messagesJson: expect.stringContaining('second'),
    }));
  });

  it('重选当前项目的路径别名保留草稿，迟到的大小写核验不能切换项目', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const workspacePath = 'C:\\项目 A\\First';
    const draft = { draft: 'keep me', files: [], images: [], mode: 'agent' as const };
    set({ workspacePath, _sessionInputState: { a: draft } });
    const waiting = deferred<boolean>();
    try {
      await get().openWorkspace('c:/项目 A/First/');
      expect(rpc).not.toHaveBeenCalled();
      rpc.mockResolvedValueOnce(true);
      await get().openWorkspace('C:/项目 A/FIRST');
      expect(rpc).toHaveBeenCalledExactlyOnceWith('same_workspace_paths',
        { left: workspacePath, right: 'C:/项目 A/FIRST' });
      rpc.mockReturnValueOnce(waiting.promise);
      const opening = get().openWorkspace('C:/项目 A/first');
      await get().openWorkspace(workspacePath);
      waiting.resolve(false);
      await opening;
      expect(rpc).toHaveBeenCalledTimes(2);
      expect(get().workspacePath).toBe(workspacePath);
      expect(get()._sessionInputState.a).toBe(draft);
    } finally {
      waiting.resolve(false);
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('重新选择正在使用的项目取消另一项在途打开，不清空输入和队列', async () => {
    const waiting = deferred<{ sessionsJson: string }>();
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'load_sessions') return waiting.promise;
      if (command === 'load_all_project_meta') return { metaJson: '{"active_session_id":"null"}' };
      if (command === 'aggregate_session_runtime') return { runtimeJson: '{}' };
      return fallback(command, ...args);
    });
    startTurn();
    const opening = get().openWorkspace('/ws/other');
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_sessions', { workspacePath: '/ws/other' }));
    await get().openWorkspace(path);
    waiting.resolve({ sessionsJson: '[]' });
    await opening;
    expect(get().workspacePath).toBe(path);
    expect(get().isLoading).toBe(true);
    expect(get().messages.map((entry) => entry.id)).toEqual(['prefix', 'tail']);
    finishTurn();
  });

  it('旧项目保存队列只使用入队时的任务，新工作区可有同名会话', async () => {
    const todo = {
      goal: 'first', currentTaskId: 't', status: 'active' as const, createdAt: 1, updatedAt: 1,
      tasks: [{ id: 't', title: 'work', description: 'work', status: 'pending' as const }],
    };
    setTodoListContext('a', todo);
    const pending = saveCurrentProjectState(get());
    get().closeWorkspace();
    setTodoListContext('a', { ...todo, goal: 'second' });
    await pending;
    const snapshot = rpc.mock.calls.find(([cmd]) => cmd === 'save_project_state')?.[1] as { stateJson: string };
    expect(JSON.parse(snapshot.stateJson).sessionTodoLists).toEqual({ a: todo });
    expect(rpc).toHaveBeenCalledWith('save_project_meta', {
      workspacePath: path, key: 'session_todo_lists', value: JSON.stringify({ a: todo }),
    });
  });

  it('重置等待撤销记录提交，失败时提示尚未保存，后续保存重试完整事务', async () => {
    const blocked = deferred<void>();
    const fallback = rpc.getMockImplementation()!;
    let attempts = 0;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'save_message_batch' && attempts++ === 0) {
        await blocked.promise;
        throw new Error('busy');
      }
      return fallback(command, ...args);
    });
    const reset = confirmedReset();
    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(get()._restoringConversation).toBe(true);
    expect(await confirmedUndo()).toMatchObject({ ok: false, message: 'turn-running' });
    blocked.resolve();
    expect(await reset).toMatchObject({ ok: true, unsaved: true, restoredInput: 'tail' });
    expect(get()._restoringConversation).toBe(false);
    expect(rpc.mock.calls.some(([cmd]) => cmd === 'save_project_state')).toBe(false);
    await saveCurrentProjectState(get());
    const updates = rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch');
    expect(updates).toHaveLength(2);
    expect(updates[1][1]).toEqual(updates[0][1]);
  });

  it('清空会话即使撤销栈未变也校验其版本，禁止另起请求提前删除回退点', async () => {
    get().clearMessages();
    await waitForAllProjectStateSaves();
    expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
      messagesJson: '[]', sessionId: 'a',
      restoreHistory: { expectedRevision: expect.any(String), value: '[]' },
    }));
    expect(rpc.mock.calls.some(([cmd]) => cmd === 'delete_checkpoints_for_session')).toBe(false);
  });

  it('文件回滚执行期间切走项目，迟到的对话重置不写入新项目', async () => {
    const response = deferred<{ ok: boolean; filesRestored: number; backupSha: string }>();
    rpc.mockImplementationOnce(() => response.promise);
    const pending = confirmedReset();
    get().closeWorkspace();
    const other = [message('other')];
    set({ workspacePath: '/ws/second', sessions: [session('a')], activeSessionId: 'a', messages: other, sessionMessages: { a: other } });
    response.resolve({ ok: true, filesRestored: 1, backupSha: 'old-backup' });
    expect((await pending).ok).toBe(false);
    expect(get().messages).toBe(other);
    expect(get()._pendingRestoreUndos).toEqual([]);
  });

  it('手动诊断晚于工作区切换时，不回写新项目', async () => {
    const report = { overallStatus: 'passed' } as Awaited<ReturnType<typeof runProjectDiagnostics>>;
    vi.mocked(runProjectDiagnostics).mockResolvedValueOnce(report);
    const result = get().refreshProjectDiagnostics();
    get().closeWorkspace();
    set({ workspacePath: '/ws/second' });
    expect(await result).toBeNull();
    expect(get().projectDiagnosticsReport).toBeNull();
  });
});
