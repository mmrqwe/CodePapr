import { getTodoListContext, resetTodoListContext, setTodoListContext } from '../../tools/todoListRegistry';
import { hydrateImageMessages } from '../../utils/chatImageStore';
import { answeredQuestionBefore } from '../../utils/planMode';
import { rememberLoadedMessageBatch } from '../../utils/projectStorage';
import { interruptedBackup, restorePreviewedBackup } from '../../utils/restoreBackup';
import { restoreExecute } from '../../utils/snapshot';
import { forgetContextSurface } from './contextSurfaceStore';
import { MAX_RESTORE_UNDOS } from './defaults';
import { sanitizeMessageForPersistence } from './persistence';
import { saveCurrentProjectState } from './projectSnapshot';
import { invalidateAgentHandle, isTurnInFlight } from './sendMessage';
import { clearQuestionDraft, evictSessionMessageCache, readSessionHistory } from './sessionHistory';
import type { AgentActions, PendingRestoreUndo, StoreGet, StoreSet } from './types';

/** The database prunes only the anchors dropped by a successful stack update. */
function pushUndo(stack: PendingRestoreUndo[], entry: PendingRestoreUndo): PendingRestoreUndo[] {
  return [...stack, entry].slice(-MAX_RESTORE_UNDOS);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function liveHistory(get: StoreGet, sessionId: string) {
  const state = get();
  return state._messageLoadFailedSessions[sessionId] ? undefined : state.sessionMessages[sessionId];
}

export function createConversationRestoreActions(
  get: StoreGet,
  set: StoreSet,
  workspaceRevision: () => number,
): Pick<AgentActions, 'resetToMessage' | 'undoConversationReset' | 'rememberFileRecovery' | 'dismissRestoreUndo'> {
  const busy = () => get().isLoading || isTurnInFlight() || get()._restoringConversation;

  return {
    rememberFileRecovery(workspacePath, backupSha) {
      if (!workspacePath || get().workspacePath !== workspacePath || !/^[a-f0-9]{40}$/i.test(backupSha)) return;
      const stack = get()._pendingRestoreUndos;
      if (stack.at(-1)?.interrupted && stack.at(-1)?.backupSha === backupSha) return;
      const recovery: PendingRestoreUndo = {
        workspacePath, filesRestored: true, backupSha, interrupted: true,
        sessionId: null, truncatedMessages: [], removedCheckpoints: {},
      };
      set({ _pendingRestoreUndos: pushUndo(stack, recovery) });
      get().noteWorkspaceMutation();
      void saveCurrentProjectState(get());
    },

    async resetToMessage(messageId, preview) {
      if (busy()) return { ok: false, reason: 'turn-running' };
      const { messages, activeSessionId: sessionId, workspacePath, _messageCheckpoints } = get();
      const revision = workspaceRevision();
      const cut = messages.findIndex((message) => message.id === messageId);
      if (!sessionId || cut < 0 || get().sessionMessagesLoading || !liveHistory(get, sessionId)) {
        return { ok: false, reason: 'message-not-found' };
      }
      const entry = _messageCheckpoints[messageId];
      const savedSha = entry?.sessionId === sessionId ? entry.sha || null : null;
      const targetSha = preview?.messagesOnly ? null : savedSha;
      if (preview && (preview.sessionId !== sessionId || preview.targetSha !== savedSha)) {
        return { ok: false, reason: 'preview-changed' };
      }
      if (targetSha && !preview?.workspaceState?.trim()) return { ok: false, reason: 'preview-changed' };
      // Quit and queued turns both observe this flag. File restoration and
      // history persistence must look like a single operation to subscribers.
      set({ _restoringConversation: true });
      try {
        let filesRestored = false;
        let filesChanged = 0;
        let backupSha: string | null = null;
        if (targetSha) {
          try {
            const result = await restoreExecute(workspacePath, targetSha, preview?.workspaceState);
            if (!result.ok) throw new Error(result.error ?? 'restore failed');
            if (!result.noChanges) {
              filesRestored = true;
              filesChanged = result.filesRestored;
              backupSha = result.backupSha ?? null;
            }
          } catch (error) {
            const backup = interruptedBackup(error);
            if (backup && revision === workspaceRevision()) get().rememberFileRecovery(workspacePath, backup.sha);
            return { ok: false, reason: 'git-failed', error: errorMessage(error) };
          }
        }

        if (revision !== workspaceRevision() || get().workspacePath !== workspacePath ||
            !get().sessions.some((session) => session.id === sessionId)) {
          return { ok: false, reason: 'message-not-found' };
        }

        // 重置点位于用户发送前。仅移除本会话的尾部，保留其他会话的锚点。
        const kept = messages.slice(0, cut);
        const previous = answeredQuestionBefore(messages, cut);
        const answeredQuestionId = previous?.id;
        if (previous) {
          kept[kept.length - 1] = { ...previous, questionAnswered: undefined };
        }
        const keptIds = new Set(kept.map((message) => message.id));
        const checkpoints = { ...get()._messageCheckpoints };
        const removed: PendingRestoreUndo['removedCheckpoints'] = {};
        for (const [id, entry] of Object.entries(checkpoints)) {
          if (entry.sessionId === sessionId && !keptIds.has(id)) {
            removed[id] = entry;
            delete checkpoints[id];
          }
        }
        get().setQueuePaused(sessionId, true);
        const todoList = getTodoListContext(sessionId) ?? undefined;
        resetTodoListContext(sessionId);
        invalidateAgentHandle(get, set);
        forgetContextSurface(workspacePath, sessionId);
        set((state) => ({
          messages: state.activeSessionId === sessionId ? kept : state.messages,
          sessionMessages: { ...state.sessionMessages, [sessionId]: kept },
          _sessionInputState: clearQuestionDraft(state, sessionId),
          _messageCheckpoints: checkpoints,
          _taskChecklists: { ...state._taskChecklists, [sessionId]: null },
          _latestContextSnapshot: null,
          _pendingRestoreUndos: pushUndo(state._pendingRestoreUndos, {
            workspacePath,
            sessionId,
            todoList,
            truncatedMessages: messages.slice(cut).map(sanitizeMessageForPersistence),
            answeredQuestionId,
            removedCheckpoints: removed,
            filesRestored,
            backupSha,
          }),
        }));
        if (filesRestored) get().noteWorkspaceMutation();
        const saved = await saveCurrentProjectState(get(), {
          purgeDeletedContent: true, restoreSessionId: sessionId, acknowledgeSessionId: sessionId,
        });
        return {
          ok: true,
          ...(workspacePath && !saved ? { unsaved: true } : {}),
          codeReset: filesRestored ? 'git' : 'none',
          filesChanged,
          messagesRemoved: messages.length - cut,
          ...(answeredQuestionId && { reopenedQuestion: true }),
          restoredInput: messages[cut].content,
          restoredImages: messages[cut].images?.filter((image) => image.data),
        };
      } finally {
        if (revision === workspaceRevision()) set({ _restoringConversation: false });
      }
    },

    async undoConversationReset(preview) {
      if (busy()) return { ok: false, message: 'turn-running' };
      const pending = get()._pendingRestoreUndos.at(-1);
      if (preview && preview.entry !== pending) return { ok: false, message: 'preview-changed' };
      if (!pending) return { ok: false, message: 'nothing-to-undo' };
      const { workspacePath, sessionId, backupSha } = pending;
      const restoreFiles = pending.filesRestored && !(sessionId && preview?.messagesOnly);
      if (restoreFiles && !preview?.workspaceState?.trim()) return { ok: false, message: 'preview-changed' };
      if (restoreFiles && !backupSha) return { ok: false, message: 'missing-backup' };
      const revision = workspaceRevision();
      const current = () => revision === workspaceRevision() && get().workspacePath === workspacePath &&
        get()._pendingRestoreUndos.at(-1) === pending;
      const stale = { ok: false, message: 'workspace-changed' };
      if (!current()) return stale;
      if (sessionId) get().setQueuePaused(sessionId, true);
      set({ _restoringConversation: true });
      try {
        // 重启或 LRU 淘汰后只剩截掉的尾部。先取齐前缀，失败时文件和撤销栈都保留。
        const cached = sessionId ? liveHistory(get, sessionId) : undefined;
        const loaded = sessionId && !cached ? await readSessionHistory(workspacePath, sessionId, current) : undefined;
        const tail = await hydrateImageMessages(workspacePath, pending.truncatedMessages, current);
        if (!current()) return stale;

        if (restoreFiles && backupSha) {
          try {
            await restorePreviewedBackup(workspacePath, backupSha, preview?.workspaceState, current);
          } catch (error) {
            if (!current()) return stale;
            const backup = interruptedBackup(error);
            if (backup) get().rememberFileRecovery(workspacePath, backup.sha);
            throw error;
          }
        }
        if (!current()) return stale;
        if (sessionId) {
          const live = liveHistory(get, sessionId);
          if (!live && loaded) {
            rememberLoadedMessageBatch(
              workspacePath, sessionId, loaded.messages.map(sanitizeMessageForPersistence), loaded.revision,
              get().sessions.find((s) => s.id === sessionId)
            );
          }
          // 重置后允许追加新消息，回放时只补上缺失的消息。
          const prefix = live ?? loaded?.messages ?? cached ?? [];
          const existingIds = new Set(prefix.map((message) => message.id));
          const restored = prefix.map((message) => message.id === pending.answeredQuestionId && message.role === 'assistant'
            ? { ...message, questionAnswered: true } : message);
          for (const message of tail) {
            if (existingIds.has(message.id)) continue;
            existingIds.add(message.id);
            restored.push(message);
          }
          set((state) => ({
            messages: state.activeSessionId === sessionId ? restored : state.messages,
            sessionMessagesLoading: state.activeSessionId === sessionId ? false : state.sessionMessagesLoading,
            sessionMessages: { ...state.sessionMessages, [sessionId]: restored },
            _sessionInputState: clearQuestionDraft(state, sessionId),
            _messageLoadFailedSessions: { ...state._messageLoadFailedSessions, [sessionId]: false },
            _messageCheckpoints: { ...pending.removedCheckpoints, ...state._messageCheckpoints },
            _latestContextSnapshot: null,
          }));
          if (pending.todoList && !getTodoListContext(sessionId)?.tasks.length) {
            setTodoListContext(sessionId, pending.todoList);
          }
          forgetContextSurface(workspacePath, sessionId);
        }
        invalidateAgentHandle(get, set);
        set({ _pendingRestoreUndos: get()._pendingRestoreUndos.slice(0, -1) });
        if (restoreFiles) get().noteWorkspaceMutation();
        const state = get();
        const saved = await saveCurrentProjectState(state, {
          restoreSessionId: sessionId ?? undefined, acknowledgeSessionId: sessionId ?? undefined,
        });
        if (workspacePath && (sessionId ? !saved : state._saveBaseline.hasUndoError)) return { ok: true, unsaved: true };
        if (revision !== workspaceRevision()) return { ok: true };
        const active = get().activeSessionId;
        evictSessionMessageCache(get, set, active ? [active] : []);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: errorMessage(error) };
      } finally {
        if (revision === workspaceRevision()) set({ _restoringConversation: false });
      }
    },

    dismissRestoreUndo() {
      const stack = get()._pendingRestoreUndos;
      const pending = stack.at(-1);
      if (!pending || get()._restoringConversation) return;
      set({ _pendingRestoreUndos: stack.slice(0, -1) });
      saveCurrentProjectState(get());
    },
  };
}
