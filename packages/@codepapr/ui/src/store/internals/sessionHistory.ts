import { hydrateImageMessages } from '../../utils/chatImageStore';
import { getTodoListContext, setTodoListContext } from '../../tools/todoListRegistry';
import { loadSessionMessages, waitForPendingProjectStateSave } from '../../utils/projectStorage';
import { MAX_RESTORE_UNDOS, SESSION_MESSAGE_CACHE_LIMIT } from './defaults';
import { finalizeCancelledToolInvocations } from './messageMutators';
import { normalizeSessionMetaList } from './persistence';
import type { AgentState, SessionMeta, StoreGet, StoreSet } from './types';

/** The empty key holds a workspace draft before a real session exists. */
export function bindInitialDraft(state: AgentState, id: string) {
  const inputs = state._sessionInputState;
  if (state.activeSessionId || !inputs['']) return inputs;
  const { '': first, ...rest } = inputs;
  return { ...rest, [id]: first };
}

export function clearQuestionDraft(state: AgentState, id: string | null) {
  const inputs = state._sessionInputState;
  if (!id || !inputs[id]?.questionDraft) return inputs;
  const { questionDraft: _answered, ...composer } = inputs[id];
  return { ...inputs, [id]: composer };
}

/** 仅暂存本次归档/删除会移除的数据。失败时合并到最新状态，不替换当前会话或重启旧回合。 */
export function captureRemovedSession(state: AgentState, session: SessionMeta) {
  const { id } = session;
  const archived = state.archivedSessions.includes(session);
  const messages = state.sessionMessages[id];
  const draft = state._sessionInputState[id];
  // The user chose to stop this session. Revisiting it after a failed
  // archive or delete must not dispatch its queued tasks without consent.
  const queue = state.queuedMessages[id]?.map(item => ({ ...item, paused: true }));
  const stats = state.sessionConversationStats[id];
  const todo = getTodoListContext(id);
  const checkpoints = Object.fromEntries(
    Object.entries(state._messageCheckpoints).filter(([, entry]) => entry.sessionId === id),
  );
  const before = state._pendingRestoreUndos;
  return (set: StoreSet) => {
    const history = messages?.map((message) => message.isStreaming
      ? finalizeCancelledToolInvocations({ ...message, isStreaming: false }) : message);
    set((s) => {
      const current = s._pendingRestoreUndos;
      const undos = [
        ...before.filter((entry) => entry.sessionId === id || current.includes(entry)),
        ...current.filter((entry) => !before.includes(entry)),
      ];
      return {
        sessions: archived ? s.sessions : normalizeSessionMetaList([session, ...s.sessions]),
        archivedSessions: archived
          ? [session, ...s.archivedSessions]
          : s.archivedSessions.filter((item) => item.id !== id),
        sessionMessages: history ? { ...s.sessionMessages, [id]: history } : s.sessionMessages,
        _sessionLru: history ? [...s._sessionLru, id] : s._sessionLru,
        _sessionInputState: draft ? { ...s._sessionInputState, [id]: draft } : s._sessionInputState,
        queuedMessages: queue ? { ...s.queuedMessages, [id]: queue } : s.queuedMessages,
        // A cancelled turn can finish accounting while the archive request is pending.
        sessionConversationStats: stats && !s.sessionConversationStats[id]
          ? { ...s.sessionConversationStats, [id]: stats }
          : s.sessionConversationStats,
        _messageCheckpoints: { ...checkpoints, ...s._messageCheckpoints },
        _pendingRestoreUndos: undos.slice(-MAX_RESTORE_UNDOS),
      };
    });
    if (todo && !getTodoListContext(id)) setTodoListContext(id, todo);
  };
}

export async function readSessionHistory(path: string, id: string, isCurrent?: () => boolean) {
  // 刚淘汰的会话可能仍在保存，须先等旧写入落盘。
  await waitForPendingProjectStateSave(path);
  const { messages, revision } = await loadSessionMessages(path, id);
  return { messages: await hydrateImageMessages(path, messages, isCurrent), revision };
}

/** SQLite can only reload acknowledged history. Cache pressure must never
 * discard a scratch session, a live turn, or an unconfirmed edit. */
export function evictSessionMessageCache(get: StoreGet, set: StoreSet, protectIds: string[]): void {
  const { sessionMessages, _sessionLru, loadingSessionId, activeSessionId, _saveBaseline, workspacePath } = get();
  const loadedIds = Object.keys(sessionMessages);
  if (!workspacePath || loadedIds.length <= SESSION_MESSAGE_CACHE_LIMIT) return;

  const { writes } = _saveBaseline;
  const protectedSet = new Set([activeSessionId, loadingSessionId, ...protectIds]);
  const loaded = new Set(loadedIds);
  const toDrop: string[] = [];
  const evict = (id: string) => {
    if (protectedSet.has(id) || writes.mustKeep(id) || !loaded.delete(id)) return;
    toDrop.push(id);
  };

  for (let i = _sessionLru.length - 1; i >= 0 && loaded.size > SESSION_MESSAGE_CACHE_LIMIT; i--) {
    evict(_sessionLru[i]);
  }
  for (const id of loaded) {
    if (loaded.size <= SESSION_MESSAGE_CACHE_LIMIT) break;
    evict(id);
  }
  if (loaded.size > SESSION_MESSAGE_CACHE_LIMIT) {
    // Many sessions may open before even the first write settles. Re-read
    // the active session when the queue drains, never the previous project.
    writes.trimOnceIdle(() => {
      if (get()._saveBaseline === _saveBaseline) evictSessionMessageCache(get, set, []);
    });
  }
  if (!toDrop.length) return;
  const next = { ...sessionMessages };
  for (const id of toDrop) delete next[id];
  set({ sessionMessages: next });
}
