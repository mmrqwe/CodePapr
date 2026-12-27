import { errorMessage } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import type { WorkMode } from '../../utils/agentPrompts';
import { getTranslation } from '../../utils/i18n';
import { listCommandDefinitions } from '../../utils/projectConfigLoader';
import { buildCommandHelpMessage } from './commandHelp';
import { generateSessionCheckpoint } from './compactionHistory';
import type { CompactionScope } from './compactionScope';
import { isSafeCheckpointInsert, type EpochCommit } from './epochCompaction';
import { appendInfoMessage } from './messageMutators';
import { captureSessionCharacterPrompt } from './promptBuilders';
import { saveCurrentProjectState } from './projectSnapshot';
import type { Settings, StoreGet, StoreSet, UndoConversationResetResult } from './types';
import { chatCompactionSettings } from './workerSettings';

type Copy = ReturnType<typeof getTranslation>;
interface Options {
  set: StoreSet;
  get: StoreGet;
  settings: Settings;
  mode: WorkMode;
  busy: boolean;
  ownsPendingSend: () => boolean;
  ownsWorkspace: () => boolean;
  scope: CompactionScope;
  commit: EpochCommit;
}

function undoNotice(result: UndoConversationResetResult, t: Copy): string {
  if (result.unsaved) return t.sessionHistoryUnsaved;
  if (result.message === 'preview-changed') return t.slashUndoPreview;
  if (result.ok) return t.slashUndoDone;
  if (result.message === 'nothing-to-undo') return t.slashUndoEmpty;
  if (result.message === 'workspace-changed') return t.slashUndoWorkspaceChanged;
  return t.slashUndoFailed.replace('{{error}}', () => result.message ?? '').trim();
}

let activeCompaction: (() => boolean) | null = null;

export function resetManualCompaction() {
  activeCompaction = null;
}

/** Help may run during a turn. Undo and manual compaction have their own busy
 * messages. Never reset the active agent's loading state for these notices. */
export async function runLocalCommand(name: string, {
  set, get, settings, mode, busy, ownsPendingSend, ownsWorkspace, scope, commit,
}: Options): Promise<boolean> {
  const initial = get();
  const { activeSessionId: sessionId, workspacePath } = initial;
  const t = getTranslation(settings.lang);
  const notice = (text: string) => {
    appendInfoMessage(set, text, sessionId, { resetLoading: false });
    return true;
  };
  if (name === 'help' || name === 'commands') {
    const custom = workspacePath ? await listCommandDefinitions(invoke, workspacePath).catch(() => []) : [];
    return ownsPendingSend() && notice(buildCommandHelpMessage(custom, settings.lang));
  }
  if (name === 'undo') {
    if (busy) return notice(t.slashUndoBusy);
    const result = await get().undoConversationReset();
    if (ownsPendingSend()) notice(undoNotice(result, t));
    return true;
  }
  if (name !== 'compact' || !sessionId) return false;
  if (busy) return notice(t.compactTurnInProgress);
  if (activeCompaction?.()) return notice(t.compactInProgress);

  const baseMessages = initial.sessionMessages[sessionId] ?? [];
  const character = captureSessionCharacterPrompt(settings, initial.sessions, sessionId, mode);
  const current = () => {
    const state = get();
    return activeCompaction === current && ownsWorkspace() && !state.isLoading &&
      state._turnSeq === initial._turnSeq && state._stopRequestedSeq === initial._stopRequestedSeq &&
      state.sessions.some(session => session.id === sessionId);
  };
  const original = (state: ReturnType<StoreGet>) => current() &&
    isSafeCheckpointInsert(baseMessages, state.sessionMessages[sessionId] ?? [], baseMessages.length);
  activeCompaction = current;
  try {
    notice(t.compactingContext);
    const checkpoint = await scope.watch(original, signal => generateSessionCheckpoint(
      chatCompactionSettings(settings), baseMessages, workspacePath, sessionId, () => original(get()), true, signal,
    ));
    if (!original(get())) return true;
    if (!checkpoint) return notice(t.compactNotNeeded);
    const result = await scope.apply({
      checkpoint, baseMessages, trigger: 'manual', sessionId, strategy: 'destroy',
      roleplay: character?.roleplay, settings, workspacePath, commit: workspacePath ? commit : async () => true,
    }, current);
    if (!result.committed || !current()) return true;

    const payload = checkpoint.message.contextCheckpoint;
    const count = payload?.sourceMessageCount ?? 0;
    const tokens = payload?.tokenStats;
    const saved = tokens ? tokens.estimatedTokensBefore - tokens.estimatedTokensAfter : 0;
    let message = t.compactDoneMessage.replace('{{count}}', count.toLocaleString(settings.lang));
    if (Number.isFinite(saved) && saved > 0) {
      message += t.compactSavedTokens.replace('{{tokens}}', saved.toLocaleString(settings.lang));
    }
    notice(message);
    saveCurrentProjectState(get());
    return true;
  } catch (error) {
    if (current() && !(error instanceof DOMException && error.name === 'AbortError')) {
      notice(t.compactFailed.replace('{{error}}', () => errorMessage(error)));
    }
    return true;
  } finally {
    if (activeCompaction === current) activeCompaction = null;
  }
}
