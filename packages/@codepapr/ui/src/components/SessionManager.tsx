import { memo, useCallback, useId, useRef, useState } from 'react';
import { getActiveWorkspaceRevision, useAgentStore, type SessionMeta } from '../store/agentStore';
import { sessionCanHardDelete } from '../utils/characterGreeting';
import { getTranslation } from '../utils/i18n';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import { useSessionOpener } from './useSessionOpener';
import { SessionViewport } from './SessionViewport';
import { hasUnsentInput } from './chat/unsentInput';

type State = ReturnType<typeof useAgentStore.getState>;

function canRemove(state: State, id: string) {
  // A failed history read is displayed as an empty list, but still has content.
  return !state._messageLoadFailedSessions[id] && state.loadingSessionId !== id
    && sessionCanHardDelete(state.sessionMessages[id]);
}

function removal(state: State, session: SessionMeta) {
  const { id } = session;
  const t = getTranslation(state.settings.lang);
  const workspace = getActiveWorkspaceRevision();
  const warnings = [
    state.loadingSessionId === id && t.sessionStopRun,
    hasUnsentInput(state, id) && t.sessionLoseDraft,
    state._pendingRestoreUndos.some((undo) => undo.sessionId === id) && t.sessionLoseUndo,
  ];
  return {
    session, workspace, permanent: canRemove(state, id),
    warning: warnings.filter(Boolean).join(state.settings.lang === 'en' ? ' ' : ''),
  };
}

type Removal = ReturnType<typeof removal>;

const SessionItem = memo(function SessionItem({ session, isActive, opening, onSelect, onRemove, restoring, t }: {
  session: SessionMeta;
  restoring: boolean;
  t: ReturnType<typeof getTranslation>;
  isActive: boolean;
  opening: boolean;
  onSelect: (button: HTMLButtonElement, id: string) => void;
  onRemove: (session: SessionMeta) => void;
}) {
  const permanent = useAgentStore((s) => canRemove(s, session.id));
  const nameId = useId();

  return (
    <div
      className={`group flex items-center gap-2 rounded-lg border px-3 transition-colors ${
        isActive ? 'border-accent-soft bg-accent-soft' : 'border-transparent hover:bg-raised'
      }`}
    >
      <button
        type="button"
        id={nameId}
        aria-current={isActive ? 'true' : undefined}
        aria-busy={opening || undefined}
        disabled={restoring}
        title={session.name}
        className={`min-w-0 flex-1 truncate py-1.5 text-left text-xs font-medium ${isActive ? 'text-accent-text' : 'text-fg-soft'}`}
        onClick={(event) => onSelect(event.currentTarget, session.id)}
      >
        {session.name}
      </button>
      {opening && (
        <span role="status" title={t.loadingSessionMessages} className="flex shrink-0">
          <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
          <span className="sr-only">{t.loadingSessionMessages}</span>
        </span>
      )}
      <button
        type="button"
        aria-describedby={nameId}
        onClick={() => onRemove(session)}
        disabled={restoring}
        className="shrink-0 px-1 py-1 text-[10px] text-fg-muted opacity-0 transition-opacity hover:text-accent-text group-hover:opacity-100 group-focus-within:opacity-100"
        title={permanent ? t.deleteSessionTip : t.archiveSessionTip}
      >
        {permanent ? t.deleteSession : t.archiveSession}
      </button>
    </div>
  );
});

export function SessionManager({ loading = false, onOpenChat }: { loading?: boolean; onOpenChat?: () => void }) {
  const sessions = useAgentStore((state) => state.sessions);
  const workspacePath = useAgentStore(state => state.workspacePath);
  const activeSessionId = useAgentStore((state) => state.activeSessionId);
  const restoring = useAgentStore((state) => state._restoringConversation);
  const { open, pendingId } = useSessionOpener(onOpenChat);
  const t = getTranslation(useAgentStore((s) => s.settings.lang));
  const [pending, setPending] = useState<Removal | null>(null);
  const create = useRef<HTMLButtonElement>(null);
  const remove = useCallback((session: SessionMeta, confirmed?: Removal) => {
    const current = useAgentStore.getState();
    setPending(null);
    if (current._restoringConversation || !current.sessions.includes(session)) return;
    const next = removal(current, session);
    if (confirmed && (confirmed.workspace !== next.workspace || confirmed.permanent !== next.permanent)) return;
    if (next.warning && next.warning !== confirmed?.warning) return setPending(next);
    if (next.permanent) current.deleteSession(session.id);
    else current.archiveSession(session.id);
    if (current.sessions.length === 1) create.current?.focus({ preventScroll: true });
  }, []);
  const label = pending?.permanent ? t.deleteSession : t.archiveSession;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="workbench-header flex items-center border-b border-line px-2">
        <button
          ref={create}
          onClick={(event) => open(event.currentTarget)}
          disabled={loading || restoring}
          title={t.newTaskTip}
          className="w-full rounded-xl bg-accent px-1 py-2 text-sm font-medium text-on-accent transition-shadow hover:shadow-md disabled:opacity-50"
        >
          {t.newTask}
        </button>
      </div>

      {sessions.length === 0 ? !loading && (
        <p className="py-6 text-center text-xs text-fg-dim select-none">{t.noTasks}</p>
      ) : (
        <SessionViewport key={workspacePath} sessions={sessions} activeId={activeSessionId} label={t.session}>
          {session => (
            <SessionItem session={session} isActive={session.id === activeSessionId} restoring={restoring}
              t={t} opening={session.id === pendingId} onSelect={open} onRemove={remove} />
          )}
        </SessionViewport>
      )}
      {pending && sessions.includes(pending.session) && (
        <DangerConfirmDialog
          title={label + ' · ' + pending.session.name}
          warning={pending.warning}
          confirmLabel={label}
          cancelLabel={t.cancel}
          onCancel={() => setPending(null)}
          onConfirm={() => remove(pending.session, pending)}
        />
      )}
    </div>
  );
}
