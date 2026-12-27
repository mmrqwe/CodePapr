import type { MidLoopCompactionCommit } from '../../agent/agentWorkerProtocol';
import { insertCheckpointAtRetainedBoundary } from '../../utils/contextCompaction';
import {
  computeCheckpointProvenanceRanges, findCheckpointInsertIndex, validateCompactionCommit,
} from '../../utils/contextSurface';
import type { createCheckpointWriter } from './checkpointCommit';
import { checkpointHistory, compactionHistory, locateBoundary } from './compactionHistory';
import type { CompactionScope } from './compactionScope';
import { isSafeCheckpointInsert } from './epochCompaction';
import { runPreCompactCurator } from './memoryTurnPipeline';
import type { Settings, StoreGet, StoreSet, UIMessage } from './types';

interface MidLoopOptions {
  set: StoreSet;
  get: StoreGet;
  settings: Settings;
  workspace: string;
  sessionId: string;
  roleplay: boolean;
  ownsTurn: (state: ReturnType<StoreGet>) => boolean;
  scope: CompactionScope;
  writer: ReturnType<typeof createCheckpointWriter>;
}

/** The worker knows which rows it folded but only the host owns the archive.
 * Acknowledge only a committed marker for this exact request. */
export function createMidLoopCommit({
  set, get, settings, workspace, sessionId, roleplay, ownsTurn, scope, writer,
}: MidLoopOptions) {
  return async (commit: MidLoopCompactionCommit): Promise<void> => {
    const { checkpointMessage: marker, checkpointMessageId: id } = commit;
    const payload = marker.contextCheckpoint ?? null;
    const request = { workspace, sessionId, payload, trigger: 'token-limit' as const };
    const reject = async (message: string): Promise<never> => {
      const error = new Error(message);
      await writer.reject({ ...request, error });
      throw error;
    };
    const changed = () => new DOMException('Conversation changed during compaction', 'AbortError');
    if (!ownsTurn(get())) throw changed();
    const live = get().sessionMessages[sessionId];
    if (!live) throw changed();
    const conflicts = (row: UIMessage) => row.id === id;
    if (!id.trim() || marker.id !== id || live.some(conflicts)) {
      return reject('Invalid or duplicate checkpoint message ID');
    }
    const validated = validateCompactionCommit(payload);
    if (!validated.ok) return reject(validated.error);

    const { messages: projected } = await compactionHistory(workspace, sessionId, live);
    if (!ownsTurn(get())) throw changed();
    const index = findCheckpointInsertIndex(
      projected, commit.sourceMessageIds, commit.retainedMessageIds,
      commit.turnUserMessageId && typeof commit.sourceAssistantRoundsInTurn === 'number'
        ? {
            userMessageId: commit.turnUserMessageId,
            checkpointMessageId: commit.turnCheckpointMessageId,
            sourceAssistantRoundsInTurn: commit.sourceAssistantRoundsInTurn,
          }
        : undefined,
    );
    if (index === null) return reject('Missing retained checkpoint anchor');
    const boundary = locateBoundary(live, projected, index);
    const ownsCompaction = (state: ReturnType<StoreGet>) => ownsTurn(state) &&
      isSafeCheckpointInsert(live, state.sessionMessages[sessionId], boundary.insertIndex);
    if (!ownsCompaction(get())) throw changed();
    if (!roleplay) {
      await scope.watch(ownsCompaction, async abortSignal => {
        abortSignal.throwIfAborted();
        await runPreCompactCurator({
          workspacePath: workspace, sessionId, foldedMessages: projected.slice(0, index), settings, abortSignal,
        });
        abortSignal.throwIfAborted();
      });
    }

    const state = get();
    const current = state.sessionMessages[sessionId];
    if (!ownsCompaction(state) || current.some(conflicts)) throw changed();
    // The worker's assistant IDs exist only in its own log. Store the selected
    // archive IDs so a later reload can find the exact same retained tail.
    const mapped = { ...marker, contextCheckpoint: marker.contextCheckpoint && {
      ...marker.contextCheckpoint, ...computeCheckpointProvenanceRanges(projected, index),
    } };
    const after = insertCheckpointAtRetainedBoundary(current, mapped, boundary.insertIndex);
    const messages = checkpointHistory(after, boundary, id);
    set({
      ...(state.activeSessionId === sessionId && { messages: after }),
      sessionMessages: { ...state.sessionMessages, [sessionId]: after },
    });
    if (!await writer.commit({ ...request, payload: mapped.contextCheckpoint ?? null, messages, checkpointMessageId: id })) {
      throw new Error('Checkpoint commit failed');
    }
  };
}
