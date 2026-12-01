import {
  saveProjectStateDirect,
  saveSession,
  saveMessageBatch,
  captureMessageBatchBaseline,
  deleteSessionById,
  saveProjectMeta,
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
import { sessionActiveCharacterMap } from '../charactersStore';

/** 项目状态落盘失败的可见提示。内部模块（无 store 依赖）直接 toast。 */
function reportProjectStateSaveError(label: string, err: unknown, lang?: AgentState['settings']['lang']): void {
  const detail = err instanceof Error ? err.message : String(err);
  const message = `${label}：${detail}`;
  console.warn('[CodePapr]', message);
  if (detail.includes('session-history-conflict')) {
    const guidance = lang === 'en'
      ? 'Another process changed this conversation. Copy any unsaved messages before reopening the workspace.'
      : '另一进程已更新此会话。重新打开工作区前，请先复制尚未保存的消息。';
    toast.error(guidance);
    return;
  }
  if (COMPAT_OVERFLOW_RE.test(detail)) {
    // 兼容快照只是旧版本回退用的全量副本（新格式表才是 source of truth），
    // 超限后每次保存都会复发同一错误——toast 只提示一次，之后仅记 console，
    // 避免每回合刷屏。转录图片引用化后正常不会再触发；仍触发说明纯文本
    // 会话过长，考虑清理旧会话。
    if (toastShownForOverflow) return;
    toastShownForOverflow = true;
  }
  toast.error(message, { title: '项目状态保存失败' });
}

const COMPAT_OVERFLOW_RE = /项目状态内容超过上限/;
let toastShownForOverflow = false;

export function toProjectSnapshot(state: AgentState): ProjectStateSnapshot {
  const todoContexts = getAllTodoListContexts();
  const sessionTodoLists: Record<string, unknown> = {};
  for (const [sessionId, ctx] of todoContexts) {
    if (ctx.tasks.length > 0) {
      sessionTodoLists[sessionId] = ctx;
    }
  }

  // 只序列化仍存在的会话消息：已删会话的残留条目（如删除与回合报错竞态
  // 产生的孤儿）不得被快照持久化。
  const knownSessionIds = new Set(state.sessions.map((session) => session.id));
  const liveSessionMessages = Object.fromEntries(
    Object.entries(state.sessionMessages).filter(([sessionId]) =>
      knownSessionIds.has(sessionId)
    )
  );

  return {
    version: 1,
    sessions: state.sessions,
    activeSessionId: state.activeSessionId,
    sessionMessages: sanitizeSessionMessagesForPersistence(liveSessionMessages),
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
  messageBaselines: ReadonlyMap<string, ReturnType<typeof captureMessageBatchBaseline>>,
  acknowledgeSessionId?: string
): Promise<string | undefined> {
  if (!state.workspacePath) return;

  const path = state.workspacePath;
  const sanitizedMessages = sanitizeSessionMessagesForPersistence(state.sessionMessages);
  let acknowledgedRevision: string | undefined;

  for (const session of state.sessions) {
    const sessionId = session.id;
    const messages = sanitizedMessages[sessionId];
    const baseline = messageBaselines.get(sessionId);
    try {
      if (!messages || !baseline) {
        await saveSession(path, session);
        continue;
      }
      const { revision, changed } = await saveMessageBatch(path, session, messages as ProjectMessage[], baseline);
      if (sessionId === acknowledgeSessionId) acknowledgedRevision = revision;
      if (!changed) {
        await saveSession(path, session);
        continue;
      }
      await maintainContextSurface(path, sessionId, messages as unknown as ContextMessageLike[], revision);
    } catch (err) {
      reportProjectStateSaveError(`保存会话「${session.name}」失败`, err, state.settings.lang);
    }
  }

  const todoContexts = getAllTodoListContexts();
  const sessionTodoLists: Record<string, unknown> = {};
  for (const [sessionId, ctx] of todoContexts) {
    if (ctx.tasks.length > 0) {
      sessionTodoLists[sessionId] = ctx;
    }
  }

  const metaPairs: [string, unknown][] = [
    ['active_session_id', state.activeSessionId],
    ['conversation_stats', state.conversationStats],
    ['session_conversation_stats', state.sessionConversationStats],
    ['session_todo_lists', sessionTodoLists],
    ['skill_enabled_by_id', state.skillEnabledById],
    ['project_diagnostics_report', state.projectDiagnosticsReport],
    ['session_active_characters', sessionActiveCharacterMap(state.sessions)],
    // 重置撤销栈持久化：重启后仍可撤销上次重置（加载见 openWorkspace）。
    ['pending_restore_undos', state._pendingRestoreUndos],
  ];

  for (const [key, value] of metaPairs) {
    try {
      await saveProjectMeta(path, key, value);
    } catch (err) {
      reportProjectStateSaveError(`保存元数据 ${key} 失败`, err);
    }
  }
  return acknowledgedRevision;
}

export function saveCurrentProjectState(
  state: AgentState,
  options?: { purgeDeletedContent?: boolean; deletedSessionId?: string; acknowledgeSessionId?: string }
): Promise<string | undefined> {
  if (!state.workspacePath) return Promise.resolve(undefined);

  const workspacePath = state.workspacePath;
  const messageBaselines = new Map<string, ReturnType<typeof captureMessageBatchBaseline>>();
  for (const session of state.sessions) {
    if (state.sessionMessages[session.id] && !state._messageLoadFailedSessions?.[session.id]) {
      messageBaselines.set(session.id, captureMessageBatchBaseline(workspacePath, session.id));
    }
  }

  return enqueueProjectStateSave(workspacePath, async () => {
    // Earlier queued saves may still contain this session. Delete the explicit
    // target in queue order so those saves cannot restore it afterward.
    if (options?.deletedSessionId !== undefined) {
      try {
        await deleteSessionById(workspacePath, options.deletedSessionId);
      } catch (err) {
        reportProjectStateSaveError('删除会话失败', err);
        return;
      }
    }
    // Use saveProjectStateDirect (no nested enqueueProjectStateSave) to avoid
    // a circular promise dependency that would deadlock the save queue and
    // prevent any data from ever reaching disk.
    try {
      await saveProjectStateDirect(workspacePath, toProjectSnapshot(state), {
        purgeDeletedContent: options?.purgeDeletedContent ?? false,
      });
    } catch (err) {
      reportProjectStateSaveError('保存项目状态(兼容)失败', err);
    }

    return saveProjectStateNormalized(state, messageBaselines, options?.acknowledgeSessionId);
  }).catch((err) => {
    reportProjectStateSaveError('保存项目状态失败', err);
    return undefined;
  });
}
