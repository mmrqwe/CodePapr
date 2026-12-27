import type { SessionInputState, StoreGet } from '../../store/internals/types';
import { attachmentScope, hasPendingAttachmentReads } from './attachmentQueue';

function hasDraft(input?: SessionInputState): boolean {
  return Boolean(input?.draft || input?.files.length || input?.images.length || input?.unsent?.length || input?.questionDraft);
}

/** The empty key belongs to a composer opened before the first session.
 * None of these inputs are restored from project history on restart. */
export function hasUnsentInput(state: ReturnType<StoreGet>, sessionId?: string): boolean {
  const { _sessionInputState: inputs, queuedMessages } = state;
  if (sessionId !== undefined) {
    return hasDraft(inputs[sessionId]) || !!queuedMessages[sessionId]?.length
      || hasPendingAttachmentReads(attachmentScope(sessionId, state));
  }
  return Object.values(inputs).some(hasDraft) || Object.values(queuedMessages).some(queue => queue.length)
    || hasPendingAttachmentReads();
}
