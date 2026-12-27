import { errorMessage } from '@codepapr/common';
import {
  loadCheckpointRecords, saveCheckpointRecord, snapshotCreateWithRetry, snapshotEnsure, snapshotList,
} from '../../utils/snapshot';
import { buildCheckpointCommitMessage, nextCheckpointSequence } from '../../utils/workspaceGitPanel';
import { toast } from '../toastStore';
import type { AgentState, StoreGet, StoreSet } from './types';

// Each open (including a return to the same path) has its own save baseline.
const reads = new WeakMap<AgentState['_saveBaseline'], Promise<void>>();

export function pendingCheckpointLoad(state: AgentState) {
  return reads.get(state._saveBaseline);
}

export function createCheckpointLoader(get: StoreGet, set: StoreSet) {
  return (path: string): Promise<void> => {
    if (!path || get().workspacePath !== path) return Promise.resolve();
    const owner = get()._saveBaseline;
    const pending = reads.get(owner);
    if (pending) return pending;
    const current = () => get().workspacePath === path && get()._saveBaseline === owner;
    const read = Promise.resolve().then(async () => {
      const lang = get().settings.lang;
      let reason = lang === 'en' ? 'Could not load file history.'
        : lang === 'zh-TW' ? '無法載入檔案歷史。' : '无法加载文件历史。';
      for (let attempt = 0; attempt < 3 && current(); attempt++) {
        try {
          const result = await snapshotEnsure(path);
          if (!current()) return;
          if (!result || typeof result.ready !== 'boolean') break;
          if (result.ready) {
            if (result.rebuilt) console.warn('[CodePapr] Rebuilt damaged file history:', path);
            await readAnchors(path, get, set, current);
            return;
          }
          reason = result.error || reason;
        } catch (error) {
          reason = (error instanceof Error ? error.message : String(error)) || reason;
        }
        // Workspace initialization can briefly contend on the Git index.
        if (current() && attempt < 2) await new Promise(resolve => setTimeout(resolve, 500));
      }
      if (current()) set({ _gitReady: false, _gitReadyError: reason, _checkpointError: null });
    }).finally(() => { reads.delete(owner); });
    reads.set(owner, read);
    set({ _gitReady: false, _gitReadyError: null });
    return read;
  };
}

async function readAnchors(path: string, get: StoreGet, set: StoreSet, current: () => boolean) {
  const previous = get()._messageCheckpoints;
  const records = await loadCheckpointRecords(path);
  if (!current()) return;
  if (!Array.isArray(records)) throw new Error('Invalid checkpoint list');
  let sequence = 0;
  // The log is only a sequence-number fallback. Never make a working
  // timeline depend on a second, unrelated history query.
  if (!records.length) {
    const log = await snapshotList(path, 200).catch(() => []);
    if (!current()) return;
    if (Array.isArray(log)) sequence = nextCheckpointSequence(log.map(s => s.label ?? '')) - 1;
  }
  const state = get();
  const anchors = { ...state._messageCheckpoints };
  const removed = new Set(state._pendingRestoreUndos.flatMap(undo => Object.keys(undo.removedCheckpoints)));
  for (const record of records) {
    const { messageId, sessionId, sha, label } = record;
    if (messageId && sha && !removed.has(messageId) && previous[messageId] === state._messageCheckpoints[messageId]) {
      anchors[messageId] = { sha, sessionId };
    }
    const number = Number(/checkpoint #(\d+)/.exec(label)?.[1]);
    if (Number.isSafeInteger(number)) sequence = Math.max(sequence, number);
  }
  // Publishing readiness separately allows reset to run before its anchor exists.
  set({
    _messageCheckpoints: anchors, _checkpointSeq: Math.max(state._checkpointSeq, sequence),
    _gitReady: true, _gitReadyError: null,
  });
}

interface MessageCheckpoint {
  get: StoreGet;
  set: StoreSet;
  sessionId: string;
  userMessageId: string;
  userMessageText: string;
  isCurrent: () => boolean;
}

/** Capture file history before the model starts. The anchor is queued with
 * project saves so closing the app also waits for it. */
export async function saveMessageCheckpoint({
  get, set, sessionId, userMessageId, userMessageText, isCurrent,
}: MessageCheckpoint) {
  const state = get();
  if (!state._gitReady || !isCurrent()) return;
  const path = state.workspacePath;
  const owner = state._saveBaseline;
  const sequence = (state._checkpointSeq ?? 0) + 1;
  const label = buildCheckpointCommitMessage({ sequence, userMessageId, userMessageText });
  try {
    const snapshot = await snapshotCreateWithRetry(path, label, { shouldAbort: () => !isCurrent() });
    if (!isCurrent()) return;
    if (!snapshot) {
      // Empty or fully ignored workspace.
      if (get()._checkpointError) set({ _checkpointError: null });
      return;
    }
    const { sha, fileCount } = snapshot;
    set(s => ({
      _messageCheckpoints: { ...s._messageCheckpoints, [userMessageId]: { sha, sessionId } },
      _checkpointSeq: sequence,
      _checkpointError: null,
    }));
    void saveCheckpointRecord(path, sessionId, userMessageId, sha, label, fileCount).catch(error => {
      const current = get();
      if (current._saveBaseline !== owner || current._messageCheckpoints[userMessageId]?.sha !== sha) return;
      const lang = current.settings.lang;
      const reason = lang === 'en' ? 'Could not save the file history link for this message.'
        : lang === 'zh-TW' ? '無法儲存此訊息與檔案快照的關聯。' : '无法保存这条消息与文件快照的关联。';
      const message = reason + ' ' + errorMessage(error);
      console.warn('[CodePapr]', message);
      set({ _persistenceError: message });
      toast.warning(message);
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (!isCurrent()) return;
    const message = errorMessage(error);
    console.warn('[CodePapr] snapshot creation failed', message);
    set({ _checkpointError: message });
  }
}
