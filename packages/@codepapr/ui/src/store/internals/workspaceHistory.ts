import type { TodoListContext } from '@codepapr/types';
import { hydrateImageMessages } from '../../utils/chatImageStore';
import {
  aggregateSessionRuntimeInDb,
  loadAllProjectMeta,
  loadProjectState,
  loadSessions,
  waitForPendingProjectStateSave,
} from '../../utils/projectStorage';
import { applySessionCharacterMap } from '../charactersStore';
import { normalizeProjectSnapshot, normalizeSessionProvider, normalizeSkillEnabledState } from './persistence';
import { readRestoreHistory, type RestoreSource } from './restoreHistory';
import { ProjectSaveBaseline } from './projectSaveBaseline';
import { readSessionHistory } from './sessionHistory';
import { addConversationRuntime, cloneConversationStats, cloneStats, getSessionConversationStats, migrateCumulativeToConversationStats } from './stats';
import type { AgentState, ConversationStats, CumulativeStats, UIMessage } from './types';

/** 先在独立对象里读取。调用方确认项目仍是用户最后的选择后，才替换 store。 */
export async function readWorkspaceHistory(path: string, restoreActive = true, isCurrent?: () => boolean) {
  await waitForPendingProjectStateSave(path);
  let normalized = false;
  const rows = await loadSessions(path, () => { normalized = true; });
  let rawRestoreHistory: string | undefined;
  let source: RestoreSource | undefined;
  const meta = await loadAllProjectMeta(path, (raw, legacyRoot) => {
    rawRestoreHistory = raw;
    source = { legacyRoot, unbound: [] };
  });
  // 兼容快照通常只含内存中的几条会话。读库出错时禁止拿它覆盖数据库。
  // Current hosts import old snapshots transactionally, including archives.
  // The fallback below is only for older hosts without that capability.
  const legacy = !normalized && rows.length === 0 && Object.keys(meta).length === 0
    ? normalizeProjectSnapshot(await loadProjectState(path))
    : undefined;
  const sessions = applySessionCharacterMap(
    legacy?.sessions ?? rows,
    (meta.session_active_characters as Record<string, string | null>) ?? {},
  ).map((session) => ({
    ...session,
    provider: normalizeSessionProvider(session.provider),
    updatedAt: session.updatedAt ?? session.createdAt,
  }));
  const selected = legacy?.activeSessionId ?? meta.active_session_id;
  const ids = new Set(sessions.map((session) => session.id));
  const previousId = typeof selected === 'string' && ids.has(selected) ? selected : null;
  const activeSessionId = restoreActive ? previousId : null;
  const sessionMessages: AgentState['sessionMessages'] = {};
  const messageLoadFailed: Record<string, boolean> = {};
  let revision: string | undefined;
  // 旧格式首次写入时保留所有会话，只为当前会话回填图片、常驻内存。
  const legacyMessages = legacy ? Object.fromEntries(sessions.map(({ id }) => [
    id, (legacy.sessionMessages[id] ?? []) as UIMessage[],
  ])) : undefined;
  if (activeSessionId) {
    if (legacyMessages) {
      sessionMessages[activeSessionId] = await hydrateImageMessages(path, legacyMessages[activeSessionId] ?? [], isCurrent);
    } else {
      try {
        const history = await readSessionHistory(path, activeSessionId, isCurrent);
        sessionMessages[activeSessionId] = history.messages;
        revision = history.revision;
      } catch {
        // 加载失败的会话只能重试，禁止回写空消息。
        sessionMessages[activeSessionId] = [];
        messageLoadFailed[activeSessionId] = true;
      }
    }
  }

  const rawStats = legacy?.sessionConversationStats ?? meta.session_conversation_stats;
  const oldStats = legacy?.sessionCumulativeStats ?? meta.session_cumulative_stats;
  const byTier = Object.entries(rawStats ?? {});
  const records = byTier.length ? byTier : Object.entries(oldStats ?? {});
  const hasSessionMap = rawStats != null || oldStats != null;
  const sessionConversationStats = Object.fromEntries(
    records.map(([id, stats]) => [id, byTier.length
      ? cloneConversationStats(stats as Partial<ConversationStats>)
      : migrateCumulativeToConversationStats(cloneStats(stats as Partial<CumulativeStats>))]),
  );
  const workspaceStats = legacy?.conversationStats ?? meta.conversation_stats;
  const conversationStats = workspaceStats || !meta.cumulative_stats
    ? cloneConversationStats(workspaceStats as Partial<ConversationStats>)
    : migrateCumulativeToConversationStats(cloneStats(meta.cumulative_stats as Partial<CumulativeStats>));
  // Early snapshots only tracked the selected conversation. Older hosts can
  // synthesize empty maps, but a cleared session can also leave a stale total.
  if (previousId && !records.length && (!hasSessionMap || (legacyMessages ?? sessionMessages)[previousId]?.length)) {
    sessionConversationStats[previousId] = conversationStats;
  }
  // 仅旧数据缺少 runtimeMs 时执行消息表聚合。
  if (sessions.some(({ id }) => sessionConversationStats[id]?.runtimeMs === undefined)) {
    try {
      const runtime = await aggregateSessionRuntimeInDb(path);
      for (const [id, ms] of Object.entries(runtime)) {
        if (sessionConversationStats[id]?.runtimeMs !== undefined) continue;
        sessionConversationStats[id] = addConversationRuntime(cloneConversationStats(sessionConversationStats[id]), ms);
      }
    } catch (err) {
      console.warn('[CodePapr] 回填会话运行时长失败:', err instanceof Error ? err.message : err);
    }
  }
  // 旧锚点没有会话归属，空串避免清空消息时误删。
  const messageCheckpoints = Object.fromEntries(
    Object.entries(legacy?.messageCheckpoints ?? {}).map(([id, sha]) => [id, { sha, sessionId: '' }]),
  );
  const pendingRestoreUndos = readRestoreHistory(meta.pending_restore_undos, path, ids, source);
  const sessionTodoLists = (legacy?.sessionTodoLists ?? meta.session_todo_lists ?? {}) as Record<string, TodoListContext>;
  const history = {
    sessions,
    activeSessionId,
    sessionMessages,
    messages: activeSessionId ? sessionMessages[activeSessionId] ?? [] : [],
    skillEnabledById: normalizeSkillEnabledState(
      legacy?.skillEnabledById ?? (meta.skill_enabled_by_id as Record<string, boolean> | undefined),
    ),
    // Deleting the selected session clears its ID and its map entry. An older
    // unscoped snapshot may still have only the top-level totals.
    conversationStats: activeSessionId || (normalized && selected === null && hasSessionMap)
      ? getSessionConversationStats(sessionConversationStats, activeSessionId)
      : conversationStats,
    sessionConversationStats,
    projectDiagnosticsReport: (legacy?.projectDiagnosticsReport ?? meta.project_diagnostics_report ?? null) as AgentState['projectDiagnosticsReport'],
    _messageCheckpoints: messageCheckpoints,
    _pendingRestoreUndos: pendingRestoreUndos,
    _saveBaseline: new ProjectSaveBaseline(pendingRestoreUndos, rawRestoreHistory, meta, source),
    _messageLoadFailedSessions: messageLoadFailed,
    _sessionLru: [
      ...(activeSessionId ? [activeSessionId] : []),
      ...sessions.filter((session) => session.id !== activeSessionId).map((session) => session.id),
    ],
  };
  return { history, revision, sessionTodoLists, legacyMessages };
}

/** A message typed without a workspace belongs to its visible scratch session.
 *  Keep other drafts in memory, leaving the project's unrelated history lazy. */
export function adoptScratchSessions(history: Awaited<ReturnType<typeof readWorkspaceHistory>>['history'],
  scratch: AgentState, revision: number) {
  const ids = new Set(history.sessions.map(session => session.id));
  if (scratch.workspacePath || scratch.sessions.some(session => ids.has(session.id))) {
    throw new Error('Cannot merge unrelated sessions');
  }
  return {
    sessions: [...scratch.sessions, ...history.sessions],
    activeSessionId: scratch.activeSessionId,
    messages: scratch.messages,
    sessionMessages: scratch.sessionMessages,
    conversationStats: scratch.conversationStats,
    sessionConversationStats: { ...history.sessionConversationStats, ...scratch.sessionConversationStats },
    _sessionLru: [...scratch._sessionLru, ...history._sessionLru],
    _sessionInputState: scratch._sessionInputState,
    _scratchOrigin: revision,
    queuedMessages: scratch.queuedMessages,
  };
}
