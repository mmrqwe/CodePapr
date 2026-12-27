import { useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { DangerConfirmDialog } from '../DangerConfirmDialog';
import { useAgentStore, type QueuedTurnMessage } from '../../store/agentStore';
import type { getTranslation } from '../../utils/i18n';

interface Props {
  session: string;
  entries: QueuedTurnMessage[];
  t: ReturnType<typeof getTranslation>;
  onEdit: (entry: QueuedTurnMessage) => void;
  focusInput: () => void;
  reading: boolean;
  running: boolean;
  blocked: boolean;
}

export function QueuedMessages({ session, entries, t, onEdit, reading, running, blocked, focusInput }: Props) {
  const listId = useId();
  const pause = useAgentStore((s) => s.setQueuePaused);
  const remove = useAgentStore((s) => s.removeQueuedMessage);
  const clear = useAgentStore((s) => s.clearQueuedMessages);
  const paused = !!entries[0]?.paused;
  const resume = paused || !running;
  const status = (paused ? t.pausedQueue : t.queueStripLabel).replace('{count}', String(entries.length));

  const [review, setReview] = useState<{ ids: string[]; turn?: number } | null>(null);
  const reviewing = review && review.ids.length === entries.length &&
    review.ids.every((id, index) => entries[index].id === id);
  const requestClear = () => {
    const state = useAgentStore.getState();
    if (state.queuedMessages[session] !== entries) return;
    if (entries.length === 1 && !entries[0].images?.length && !entries[0].attachedFiles?.length) {
      clear(session);
      focusInput();
      return;
    }
    pause(session, true);
    setReview({ ids: entries.map(({ id }) => id), turn: !paused && running ? state._turnSeq : undefined });
  };

  function closeReview(confirmed: boolean) {
    const state = useAgentStore.getState();
    setReview(null);
    if (!reviewing || state.activeSessionId !== session || state.queuedMessages[session] !== entries) return;
    if (confirmed) {
      clear(session);
      requestAnimationFrame(focusInput);
    } else if (state.isLoading && state.loadingSessionId === session && state._turnSeq === review?.turn) {
      // If the turn finished during confirmation it may have failed or asked
      // the user a question. Only resume while the same turn is still running.
      pause(session, false);
    }
  }

  return (
    <div className="mb-1.5 flex flex-col gap-1 rounded-xl border border-line bg-raised px-3 py-2" data-testid="queue-strip">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span role="status" className={paused ? 'text-warn' : 'text-fg-muted'}>{status}</span>
        <div className="flex shrink-0 gap-2">
          <button
            type="button" data-resume-queue={resume || undefined} disabled={blocked && resume}
            onClick={() => pause(session, !resume)}
            className="rounded px-1 text-accent-text hover:underline disabled:opacity-50"
          >
            {paused ? t.resumeQueue : running ? t.pauseQueue : t.sendNextInQueue}
          </button>
          <button type="button" onClick={requestClear}
            className="rounded px-1 text-fg-soft transition-colors hover:text-fg">
            {t.clearQueue}
          </button>
        </div>
      </div>
      <ol className="flex max-h-28 flex-col gap-1 overflow-y-auto overscroll-contain">
        {entries.map((entry, index) => (
          <li key={entry.id} className="flex min-w-0 items-center gap-2">
            <span id={`${listId}-${index}`} className="min-w-0 flex-1 truncate text-xs text-fg" title={entry.displayText}>
              {entry.displayText}
            </span>
            {!!entry.images?.length && <span className="shrink-0 text-[10px] text-fg-muted">🖼️ {entry.images.length}</span>}
            {!!entry.attachedFiles?.length && (
              <span className="shrink-0 text-[10px] text-fg-muted" title={entry.attachedFiles.map((f) => f.name).join('\n')}>
                📎 {entry.attachedFiles.length}
              </span>
            )}
            {entry.original && (
              <button type="button" onClick={() => onEdit(entry)} data-edit-queued disabled={reading}
                title={t.editQueuedMessage} aria-label={t.editQueuedMessage} aria-describedby={`${listId}-${index}`}
                className="shrink-0 rounded p-1 text-fg-soft hover:bg-hover hover:text-fg disabled:opacity-50">
                <svg aria-hidden className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M15 5l4 4m-16 12 5-1L21 7a2.8 2.8 0 00-4-4L4 16l-1 5Z" />
                </svg>
              </button>
            )}
            <button type="button" aria-label={t.removeFromQueue} title={t.removeFromQueue} data-remove-queued
              aria-describedby={`${listId}-${index}`}
              onClick={(event) => {
                const row = event.currentTarget.closest('li');
                const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
                const fallback = adjacent?.querySelector<HTMLButtonElement>('[data-remove-queued]');
                remove(entry.id);
                if (fallback) fallback.focus();
                else focusInput();
              }}
              className="shrink-0 rounded p-1 text-fg-soft transition-colors hover:text-danger">
              <svg aria-hidden className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </li>
        ))}
      </ol>
      {reviewing && createPortal(
        <DangerConfirmDialog
          title={t.clearQueue}
          warning={t.clearQueueWarning.replace('{count}', String(entries.length))}
          confirmLabel={t.clearQueue} cancelLabel={t.cancel}
          onConfirm={() => closeReview(true)} onCancel={() => closeReview(false)}
        />, document.body,
      )}
    </div>
  );
}
