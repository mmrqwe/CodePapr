import { useCallback, useMemo } from 'react';
import {
  getActiveWorkspaceRevision, useAgentStore, type ImagePreview, type QueuedTurnMessage, type SessionInputState, type TextFileAttachment,
} from '../../store/agentStore';
import type { IImageContent } from '@codepapr/types';
import type { WorkMode } from '../../utils/agentPrompts';
import { DEFAULT_SESSION_INPUT, NO_PENDING_FILES, NO_PENDING_IMAGES } from './utils';
import { attachmentScope, hasPendingAttachmentReads } from './attachmentQueue';

type Update = (state: SessionInputState) => SessionInputState;

function hasContent(state: SessionInputState) {
  return Boolean(state.draft || state.images.length || state.files.length);
}

export function restoreRejectedDraft(state: SessionInputState, original: SessionInputState, scope: string): SessionInputState {
  const { mode, draft, images, files } = original;
  // An in-flight import belongs to the next draft. Merging it with the
  // refused message could silently evict attachments at the file limit.
  if (!hasContent(state) && !hasPendingAttachmentReads(scope)) return { ...state, draft, images, files };
  return { ...state, unsent: [{ mode, draft, images, files }, ...(state.unsent ?? [])] };
}

function takeUnsent(state: SessionInputState, discard: boolean) {
  const { unsent, questionDraft, ...current } = state;
  if (!unsent?.length) return state;
  const [first, ...rest] = unsent;
  if (!discard && hasContent(state)) rest.push(current);
  return { ...(discard ? current : first), questionDraft, unsent: rest.length ? rest : undefined };
}

/** File reads, clipboard imports and submissions may finish after switching sessions.
 *  Each callback owns the draft it started with, including its workspace lifetime. */
export function useSessionDraft(workspacePath: string, activeSessionId: string | null) {
  const revision = getActiveWorkspaceRevision();
  const key = activeSessionId ?? '';
  const current = useAgentStore((state) => state._sessionInputState[key]);
  const scope = attachmentScope(activeSessionId);

  const apply = useCallback((update: Update, id = activeSessionId) => {
    const state = useAgentStore.getState();
    if (scope !== attachmentScope(activeSessionId, state)) return;
    if (state.activeSessionId !== id && (!id || !state.sessions.some((session) => session.id === id))) return;
    const previous = state._sessionInputState[id ?? ''] ?? DEFAULT_SESSION_INPUT;
    const next = update(previous);
    if (next !== previous) state.setSessionInputState(id ?? '', next);
  }, [activeSessionId, scope]);

  // Bind first uploads and submissions before starting asynchronous work.
  // Two file selections in one event turn belong to the same new session.
  const claimOwner = useMemo(() => {
    let id = activeSessionId;
    return () => {
      const state = useAgentStore.getState();
      if (state.workspacePath !== workspacePath || getActiveWorkspaceRevision() !== revision
        || state.activeSessionId !== id) return;
      if (!id) {
        state.newSession();
        id = useAgentStore.getState().activeSessionId;
      }
      if (!id) return;
      const session = id;
      return {
        scope: attachmentScope(session),
        session,
        updateDraft: (update: Update) => apply(update, session),
      };
    };
  }, [activeSessionId, apply, revision, workspacePath]);

  const claimSubmission = () => {
    // Enter + click on the same render must not send the same input twice.
    const state = useAgentStore.getState();
    if (state.activeSessionId !== activeSessionId || state._sessionInputState[key] !== current) return;
    return claimOwner();
  };

  const takeQueued = (entry: QueuedTurnMessage) => {
    const state = useAgentStore.getState();
    const { sessionId, original } = entry;
    if (!original || sessionId !== activeSessionId || state.activeSessionId !== sessionId
      || revision !== getActiveWorkspaceRevision() || state.workspacePath !== workspacePath
      || !state.queuedMessages[sessionId]?.includes(entry)) return;
    state.removeQueuedMessage(entry.id);
    apply(({ unsent, questionDraft, ...previous }) => ({
      ...original, questionDraft, unsent: hasContent(previous) ? [previous, ...(unsent ?? [])] : unsent,
    }));
  };

  const replaceAfterReset = (text: string, images: IImageContent[] = []) => apply((state) => {
    const { unsent, ...previous } = state;
    const next = images.map((image, index) => ({
      ...image, id: 'reset-' + index, dataUri: `data:${image.mediaType};base64,${image.data}`,
    }));
    const isSame = previous.draft === text && !previous.files.length
      && previous.images.length === next.length
      && previous.images.every((image, index) => image.dataUri === next[index].dataUri);
    if (isSame) return state;
    return {
      mode: previous.mode, draft: text, images: next, files: [],
      unsent: hasContent(previous) ? [previous, ...(unsent ?? [])] : unsent,
    };
  });

  const setInput = useCallback((value: string | ((text: string) => string)) =>
    apply((state) => ({ ...state, draft: typeof value === 'function' ? value(state.draft) : value })), [apply]);
  const setPendingImages = useCallback((value: ImagePreview[] | ((images: ImagePreview[]) => ImagePreview[])) =>
    apply((state) => ({ ...state, images: typeof value === 'function' ? value(state.images) : value })), [apply]);
  const setPendingFiles = useCallback((value: TextFileAttachment[] | ((files: TextFileAttachment[]) => TextFileAttachment[])) =>
    apply((state) => ({ ...state, files: typeof value === 'function' ? value(state.files) : value })), [apply]);
  const setMode = useCallback((value: WorkMode | ((mode: WorkMode) => WorkMode)) =>
    apply((state) => {
      const mode = typeof value === 'function' ? value(state.mode) : value;
      return mode === state.mode ? state : { ...state, mode };
    }), [apply]);

  return {
    scope, claimOwner, takeQueued,
    updateDraft: apply, replaceAfterReset, unsent: current?.unsent,
    takeUnsent: (discard = false) => apply((state) => takeUnsent(state, discard)),
    input: current?.draft ?? '', pendingImages: current?.images ?? NO_PENDING_IMAGES,
    pendingFiles: current?.files ?? NO_PENDING_FILES, mode: current?.mode ?? 'agent',
    setInput, setPendingImages, setPendingFiles, setMode, claimSubmission,
  };
}
