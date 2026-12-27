import { useEffect, useState } from 'react';
import { useAgentStore, type SessionMeta } from '../../store/agentStore';
import { DangerConfirmDialog } from '../DangerConfirmDialog';
import { FieldCard } from '../forms';
import type { Translation } from './types';
import type { Lang } from '../../utils/i18n';

function formatArchivedAt(timestamp: number | null | undefined, lang: Lang): string {
  if (typeof timestamp !== 'number' || timestamp <= 0) return '';
  const locale = lang === 'en' ? 'en-US' : lang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
  return new Date(timestamp).toLocaleString(locale);
}

export function SettingsArchivedSessions({ t, currentLang }: { t: Translation; currentLang: Lang }) {
  const workspacePath = useAgentStore((state) => state.workspacePath);
  const archivedSessions = useAgentStore((state) => state.archivedSessions);
  const loadArchivedSessions = useAgentStore((state) => state.loadArchivedSessions);
  const restoreArchivedSession = useAgentStore((state) => state.restoreArchivedSession);
  const deleteArchivedSession = useAgentStore((state) => state.deleteArchivedSession);
  const [request, setRequest] = useState(0);
  const [status, setStatus] = useState<'loading' | 'failed' | 'ready'>('loading');
  const [pending, setPending] = useState<SessionMeta | null>(null);
  const [restoring, setRestoring] = useState<SessionMeta[]>([]);

  async function restore(session: SessionMeta) {
    if (!useAgentStore.getState().archivedSessions.includes(session)) return;
    setRestoring(rows => [...rows, session]);
    try {
      await restoreArchivedSession(session.id);
    } finally {
      setRestoring(rows => rows.filter(row => row !== session));
    }
  }

  useEffect(() => {
    let current = true;
    setStatus('loading');
    setPending(null);
    void loadArchivedSessions().then((ok) => {
      if (current) setStatus(ok ? 'ready' : 'failed');
    });
    return () => { current = false; };
  }, [loadArchivedSessions, workspacePath, request]);

  return (
    <FieldCard>
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-[0.18em] text-fg-muted">
        {t.archivedSessions}
      </h3>
      <p className="mb-3 text-xs leading-relaxed text-fg-muted">{t.archivedSessionsDesc}</p>

      {!workspacePath && (
        <p className="text-xs text-fg-dim">{t.archivedSessionsNeedWorkspace}</p>
      )}

      {workspacePath && status === 'loading' && (
        <p role="status" className="text-xs text-fg-muted">{t.loadingSessionMessages}</p>
      )}
      {workspacePath && status === 'failed' && (
        <div role="alert" className="flex items-center justify-between gap-2 text-xs text-danger">
          {currentLang === 'en' ? 'Could not load archived sessions.' : currentLang === 'zh-TW'
            ? '無法載入已歸檔的會話。' : '无法读取归档会话。'}
          <button type="button" className="rounded-lg border border-line px-3 py-1.5 text-fg"
            onClick={() => setRequest((n) => n + 1)}>{t.onboardingRetry}</button>
        </div>
      )}
      {workspacePath && status === 'ready' && archivedSessions.length === 0 && (
        <p className="text-xs text-fg-dim">{t.noArchivedSessions}</p>
      )}

      {workspacePath && status === 'ready' && archivedSessions.length > 0 && (
        <div className="space-y-2">
          {archivedSessions.map((session) => (
            <div
              key={session.id}
              className="flex items-center gap-2 rounded-xl border border-line bg-raised px-3 py-2"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-fg">{session.name}</p>
                {typeof session.archivedAt === 'number' && session.archivedAt > 0 && (
                  <p className="truncate text-[10px] text-fg-dim">
                    {formatArchivedAt(session.archivedAt, currentLang)}
                  </p>
                )}
              </div>
              <button
                type="button"
                disabled={restoring.includes(session)}
                aria-busy={restoring.includes(session)}
                onClick={() => void restore(session)}
                className="rounded-lg border border-accent-soft px-2.5 py-1 text-[11px] font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft disabled:opacity-50"
              >
                {t.restoreSession}
              </button>
              <button
                type="button"
                disabled={restoring.includes(session)}
                onClick={() => setPending(session)}
                className="rounded-lg border border-line px-2.5 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:border-danger-bg hover:text-danger disabled:opacity-50"
              >
                {t.deleteArchivedSession}
              </button>
            </div>
          ))}
        </div>
      )}
      {pending && archivedSessions.includes(pending) && (
        <DangerConfirmDialog
          title={t.deleteArchivedSession}
          warning={t.deleteArchivedSessionConfirm.replace('{name}', () => pending.name)}
          confirmLabel={t.deleteArchivedSession}
          cancelLabel={t.cancel}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            setPending(null);
            if (useAgentStore.getState().archivedSessions.includes(pending)) deleteArchivedSession(pending.id);
          }}
        />
      )}
    </FieldCard>
  );
}
