import {
  saveProjectStateDirect,
  saveMessageBatch,
  captureMessageBatchBaseline,
  deleteSessionById,
  enqueueProjectStateSave,
  type ProjectStateSnapshot,
  type ProjectMessage,
} from '../../utils/projectStorage';
import { getAllTodoListContexts } from '../../tools/todoListRegistry';
import { sanitizeSessionMessagesForPersistence } from './persistence';
import { toast } from '../toastStore';
import { maintainContextSurface } from './contextSurfaceStore';
import type { ContextMessageLike } from '../../utils/contextCompaction';
import type { AgentState } from './types';

/** 项目状态落盘失败的可见提示。内部模块（无 store 依赖）直接 toast。 */
function reportProjectStateSaveError(label: string, err: unknown, lang?: AgentState['settings']['lang']): void {
  const detail = err instanceof Error ? err.message : String(err);
  const message = `${label}：${detail}`;
  console.warn('[CodePapr]', message);
  if (detail.includes('project-purge-pending')) {
    toast.warning(lang === 'en'
      ? 'Changes saved. Database cleanup is still pending and will be retried on the next save.'
      : lang === 'zh-TW'
        ? '變更已儲存。資料庫清理尚未完成，下次儲存時會重試。'
        : '更改已保存。数据库清理尚未完成，下次保存时会重试。');
    return;
  }
  if (detail.includes('restore-history-conflict')) {
    toast.error(lang === 'en'
      ? 'Another window changed the undo history. Your reset was not saved. Copy unsaved messages before reopening the project.'
      : lang === 'zh-TW'
        ? '另一個視窗已修改撤銷記錄。這次重設尚未儲存，重新開啟專案前請先複製未儲存的訊息。'
        : '另一个窗口已修改撤销记录。这次重置尚未保存，重新打开项目前请先复制未保存的消息。');
    return;
  }
  if (detail.includes('session-history-conflict')) {
    const guidance = lang === 'en'
      ? 'Another process changed this conversation. Copy any unsaved messages before reopening the workspace.'
      : lang === 'zh-TW'
        ? '另一個程序已更新此會話。重新開啟工作區前，請先複製尚未儲存的訊息。'
        : '另一进程已更新此会话。重新打开工作区前，请先复制尚未保存的消息。';
    toast.error(guidance);
    return;
  }
  toast.error(message, { title: '项目状态保存失败' });
}

/** 注册表随工作区切换而清空，必须在进入异步写队列前捕获。 */
function captureSessionTodos(state: AgentState): Record<string, unknown> {
  const todoContexts = getAllTodoListContexts();
  const sessionTodoLists: Record<string, unknown> = {};
  for (const [id, ctx] of todoContexts) {
    // 归档会话不在侧栏列表中，但仍保留本项目的统计和任务，直至用户永久删除。
    if (ctx.tasks.length && (state.sessionConversationStats?.[id] || state.sessions.some((s) => s.id === id))) {
      sessionTodoLists[id] = ctx;
    }
  }
  return sessionTodoLists;
}

function sanitizeLiveMessages(state: AgentState): AgentState['sessionMessages'] {
  // 只序列化仍存在的会话消息：已删会话的残留条目（如删除与回合报错竞态
  // 产生的孤儿）不得被快照持久化。
  const knownSessionIds = new Set(state.sessions.map((session) => session.id));
  const liveSessionMessages = Object.fromEntries(
    Object.entries(state.sessionMessages).filter(([sessionId]) =>
      knownSessionIds.has(sessionId) && !state._messageLoadFailedSessions?.[sessionId]
    )
  );

  return sanitizeSessionMessagesForPersistence(liveSessionMessages);
}

export function toProjectSnapshot(
  state: AgentState,
  sessionTodoLists = captureSessionTodos(state),
  sanitized = sanitizeLiveMessages(state),
): ProjectStateSnapshot {
  // 兼容副本和主表只做一次脱敏。仅为需要去重的工具调用分配副本。
  const sessionMessages = Object.fromEntries(Object.entries(sanitized).map(([id, messages]) => [
    id,
    messages.map((message) => {
      const tools = message.toolInvocations;
      if (!tools?.some((tool) => tool.contextContent === tool.output)) return message;
      return {
        ...message,
        toolInvocations: tools.map((tool) => {
          if (tool.contextContent !== tool.output) return tool;
          const { contextContent: _duplicate, ...rest } = tool;
          return rest;
        }),
      };
    }),
  ]));

  return {
    version: 1,
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    sessionMessages,
    skillEnabledById: { ...state.skillEnabledById },
    sessionTodoLists,
    conversationStats: state.conversationStats,
    sessionConversationStats: state.sessionConversationStats,
    projectDiagnosticsReport: state.projectDiagnosticsReport,
    updatedAt: Date.now(),
  };
}

async function saveProjectStateNormalized(
  state: AgentState,
  sessionTodoLists: Record<string, unknown>,
  sanitizedMessages: AgentState['sessionMessages'],
  messageBaselines: ReadonlyMap<string, ReturnType<typeof captureMessageBatchBaseline>>,
  acknowledgeSessionId?: string,
  restoreSessionId?: string,
  onTurnReady?: () => void,
): Promise<string | undefined> {
  if (!state.workspacePath) return;

  const path = state.workspacePath;
  let acknowledgedRevision: string | undefined;
  // Bind a reset or undo to the same database transaction as its messages.
  // Never save the stack separately after a rejected message batch.
  const saved = state._saveBaseline;
  let failed = false;
  let surfacesCommitted = true;
  const revisions: [string, string][] = [];
  const pending = saved.restore.prepare(state._pendingRestoreUndos, restoreSessionId, path);
  const owner = pending?.sessionId && state.sessions.some((s) => s.id === pending.sessionId)
    ? pending.sessionId : undefined;

  for (const session of state.sessions) {
    const sessionId = session.id;
    const messages = sanitizedMessages[sessionId];
    const baseline = messageBaselines.get(sessionId);
    // 未加载、读取失败或被淘汰的会话没有本地更新，不能回写陈旧的元数据。
    if (!messages || !baseline) continue;
    try {
      const update = owner === sessionId ? pending?.update : undefined;
      const { revision, changed } = await saveMessageBatch(
        path, session, messages as ProjectMessage[], baseline, update, state.sessionMessages[sessionId],
      );
      saved.writes.accept(sessionId);
      revisions.push([sessionId, revision]);
      if (update) pending?.commit();
      if (sessionId === acknowledgeSessionId) acknowledgedRevision = revision;
      if (!changed) continue;
      saved.compatibilityShape = undefined;
      const committed = await maintainContextSurface(path, sessionId, messages as unknown as ContextMessageLike[], revision);
      if (!committed) surfacesCommitted = false;
    } catch (err) {
      failed = true;
      if (saved.writes.reject(sessionId, err)) {
        reportProjectStateSaveError(`保存会话「${session.name}」失败`, err, state.settings.lang);
      }
    }
  }

  const historyFailed = failed;
  try {
    await saved.saveStandaloneUndo(path, owner ? null : pending);
  } catch (err) {
    failed = true;
    reportProjectStateSaveError('保存撤销记录失败', err, state.settings.lang);
  }

  // Never mirror rejected messages into the legacy snapshot or publish
  // statistics from the wrong revision of a conversation.
  if (historyFailed) return acknowledgedRevision;

  const metaPairs: [string, unknown][] = [
    ['active_session_id', state.activeSessionId],
    ['conversation_stats', state.conversationStats],
    ['session_conversation_stats', state.sessionConversationStats],
    ['session_todo_lists', sessionTodoLists],
    ['skill_enabled_by_id', state.skillEnabledById],
    ['project_diagnostics_report', state.projectDiagnosticsReport],
  ];

  for (const [key, value] of metaPairs) {
    try {
      await saved.saveMetadata(path, key, value);
    } catch (err) {
      failed = true;
      reportProjectStateSaveError(`保存元数据 ${key} 失败`, err);
    }
  }

  // A cold session may enter or leave the in-memory cache even when
  // nothing in its transcript changes. Track the exact set copied.
  const shape = JSON.stringify([state.sessions, revisions]);
  if (!failed && (saved.purgePending || saved.compatibilityShape !== shape)) {
    try {
      const mirror = saveProjectStateDirect(path, toProjectSnapshot(state, sessionTodoLists, sanitizedMessages), {
        purgeDeletedContent: saved.purgePending,
      });
      // History, surface, undo and metadata were acknowledged. Keep the
      // mirror in this writer so subsequent saves and exit still await it.
      if (acknowledgedRevision && surfacesCommitted && !saved.purgePending) onTurnReady?.();
      await mirror;
      saved.compatibilityShape = shape;
      saved.purgePending = false;
    } catch (err) {
      reportProjectStateSaveError('保存项目状态(兼容)失败', err, state.settings.lang);
    }
  }
  return acknowledgedRevision;
}

export function saveCurrentProjectState(
  state: AgentState,
  options?: {
    purgeDeletedContent?: boolean;
    deletedSession?: AgentState['sessions'][number];
    onDeleteFailure?: () => void;
    acknowledgeSessionId?: string;
    restoreSessionId?: string;
    clearedSessionId?: string;
    turnStartSessionId?: string;
  }
): Promise<string | undefined> {
  if (!state.workspacePath) return Promise.resolve(undefined);

  const workspacePath = state.workspacePath;
  const deleted = options?.deletedSession;
  // Keep the exact object captured at click time. Writes already in this
  // queue may advance it, while an independent reload must not do so.
  const deleteBaseline = deleted && captureMessageBatchBaseline(workspacePath, deleted.id);
  const sessionTodoLists = captureSessionTodos(state);
  const messageBaselines = new Map<string, ReturnType<typeof captureMessageBatchBaseline>>();
  for (const session of state.sessions) {
    if (state.sessionMessages[session.id] && !state._messageLoadFailedSessions?.[session.id]) {
      messageBaselines.set(session.id, captureMessageBatchBaseline(workspacePath, session.id));
    }
  }

  const turnId = options?.turnStartSessionId;
  let onTurnReady: (() => void) | undefined;
  const turnReady = turnId && turnId === state.activeSessionId && !deleted && !options?.clearedSessionId
    && !options?.restoreSessionId && !options?.acknowledgeSessionId
    ? new Promise<void>(resolve => { onTurnReady = resolve; })
    : undefined;
  const release = state._saveBaseline.writes.hold(messageBaselines.keys());
  return enqueueProjectStateSave(workspacePath, async () => {
    // Earlier queued saves may still contain this session. Delete the explicit
    // target in queue order so those saves cannot restore it afterward.
    if (deleted) {
      try {
        const history = state._saveBaseline.restore;
        const archived = deleted.archivedAt != null;
        const revision = await deleteSessionById(workspacePath, deleted.id, {
          createdAt: deleted.createdAt, archived,
          expectedRevision: (archived ? deleted.archivedRevision : deleteBaseline?.revision) ?? null,
          expectedRestoreRevision: history.expectedRevision,
        });
        history.commitDeletion(deleted.id, revision);
        state._saveBaseline.writes.accept(deleted.id);
      } catch (err) {
        options?.onDeleteFailure?.();
        if (/(?:session|restore)-history-conflict/.test(String(err))) {
          toast.error(state.settings.lang === 'en'
            ? 'The conversation or undo history changed in another window. Deletion canceled. Reopen the project to refresh it.'
            : state.settings.lang === 'zh-TW'
              ? '其他視窗已變更對話或撤銷記錄，已取消刪除。請重新開啟專案以更新。'
              : '其他窗口已更改对话或撤销记录，已取消删除。请重新打开项目以刷新。');
          return;
        }
        reportProjectStateSaveError('删除会话失败', err, state.settings.lang);
        return;
      }
    }
    if (options?.clearedSessionId) state._saveBaseline.restore.forgetUnbound(options.clearedSessionId);
    if (options?.purgeDeletedContent) state._saveBaseline.purgePending = true;
    return saveProjectStateNormalized(
      state, sessionTodoLists, sanitizeLiveMessages(state), messageBaselines,
      options?.acknowledgeSessionId ?? turnId, options?.restoreSessionId, onTurnReady,
    );
  }, turnReady).catch((err) => {
    // A preprocessing error can fail the whole batch before the per-session catch.
    for (const id of messageBaselines.keys()) state._saveBaseline.writes.reject(id, err);
    reportProjectStateSaveError('保存项目状态失败', err);
    return undefined;
  }).finally(release);
}
