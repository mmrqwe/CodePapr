import { errorMessage } from '@codepapr/common';
import { toast } from '../toastStore';
import { getTranslation, type Lang } from '../../utils/i18n';
import {
  clearCompactionInFlight, commitContextCheckpoint, failContextCheckpoint,
  getContextSurfaceCached, markCompactionInFlight, verifyCompactionLanded,
} from './contextSurfaceStore';
import type { EpochCommitRequest } from './epochCompaction';
import { removeMessageById, updateSessionMessage } from './messageMutators';
import { saveCurrentProjectState } from './projectSnapshot';
import type { StoreGet, StoreSet } from './types';

type FailedCommit = Pick<EpochCommitRequest, 'sessionId' | 'workspace' | 'payload' | 'trigger'> & {
  error: unknown;
  checkpointMessageId?: string;
};

export function createCheckpointWriter(set: StoreSet, get: StoreGet, ownsWorkspace: () => boolean, lang?: Lang) {
  /** A lost IPC response can follow a successful transaction. Only roll back a
   * provisional archive row if the host could not confirm the commit. */
  async function reject({ sessionId, workspace, payload, trigger, error, checkpointMessageId }: FailedCommit) {
    const failureMessage = errorMessage(error);
    const id = payload?.compactionId;
    if (checkpointMessageId && id && await verifyCompactionLanded(workspace, sessionId, id)) {
      return true;
    }
    await failContextCheckpoint({
      workspacePath: workspace, sessionId, payload, trigger, failureCode: 'commit_failed', failureMessage,
    });
    if (!ownsWorkspace()) return false;
    const t = getTranslation(lang);
    if (checkpointMessageId) {
      removeMessageById(set, sessionId, checkpointMessageId);
      saveCurrentProjectState(get());
    }
    const notice = checkpointMessageId ? t.compactRollback : t.compactFailed;
    toast.warning(notice.replace('{{error}}', () => failureMessage), { durationMs: 8000 });
    return false;
  }

  /** ADR-005. Persist the archive first, then bind the new model view to that
   * exact revision. No view should refer to an unacknowledged archive row. */
  async function commit(request: EpochCommitRequest): Promise<boolean> {
    if (!ownsWorkspace()) return false;
    const { sessionId, workspace, messages, trigger, payload, checkpointMessageId } = request;
    const id = payload?.compactionId;
    if (id) markCompactionInFlight(id);
    let result: { compactionId: string; generation: number };
    try {
      const revision = await saveCurrentProjectState(get(), { acknowledgeSessionId: sessionId });
      if (!revision) throw new Error('Checkpoint history could not be saved');
      result = await commitContextCheckpoint({
        workspacePath: workspace, sessionId, messages, trigger,
        expectedHistoryRevision: revision, expectedCheckpointId: checkpointMessageId,
      });
    } catch (error) {
      const landed = await reject({ ...request, error });
      if (!landed || !id) return false;
      const surface = await getContextSurfaceCached(workspace, sessionId).catch(() => null);
      if (surface?.compactionId !== id) return true;
      result = { compactionId: id, generation: surface.generation };
    } finally {
      if (id) clearCompactionInFlight(id);
    }

    if (!ownsWorkspace()) return true;
    const { generation, compactionId } = result;
    updateSessionMessage(set, sessionId, checkpointMessageId, (message) => {
      const previous = message.contextCheckpoint;
      const parentGeneration = generation > 0 ? generation - 1 : undefined;
      if (!previous || (previous.generation === generation && previous.compactionId === compactionId &&
        previous.parentGeneration === parentGeneration)) return message;
      return {
        ...message,
        contextCheckpoint: { ...previous, compactionId, generation, parentGeneration },
      };
    });
    return true;
  }

  return { commit, reject };
}
