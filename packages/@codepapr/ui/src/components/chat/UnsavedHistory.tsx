import { useRef, useState } from 'react';
import { useAgentStore } from '../../store/agentStore';
import { saveCurrentProjectState } from '../../store/internals/projectSnapshot';
import type { SaveIssue } from '../../store/internals/sessionWrites';
import { copyText } from '../../utils/copyText';
import { getTranslation, type Lang } from '../../utils/i18n';

export function UnsavedHistory({ lang, id, issue }: { lang: Lang; id: string; issue: SaveIssue }) {
  const t = getTranslation(lang);
  const session = useAgentStore((s) => s.sessions.find((item) => item.id === id));
  const active = useAgentStore((s) => s.activeSessionId === id);
  const hasText = useAgentStore((s) => active && s.sessionMessages[id]?.some((m) => !m.hidden && m.content));
  const [retrying, setRetrying] = useState(false);
  const saving = useRef(false);
  if (!session) return null;

  const reason = issue === 'history' ? t.sessionSaveConflict : issue === 'undo' ? t.sessionUndoConflict : '';
  const retry = async () => {
    if (saving.current) return;
    saving.current = true;
    setRetrying(true);
    try {
      await saveCurrentProjectState(useAgentStore.getState());
    } finally {
      saving.current = false;
      setRetrying(false);
    }
  };
  const transcript = () => {
    const you = lang === 'en' ? 'You' : '你';
    const error = lang === 'en' ? 'Error' : lang === 'zh-TW' ? '錯誤' : '错误';
    // Only copy visible conversation text on request. Raw prompts, tool output,
    // attachments, reasoning and hidden context stay out of the clipboard.
    return (useAgentStore.getState().sessionMessages[id] ?? [])
      .filter((m) => !m.hidden && m.content)
      .map((m) => [m.role === 'user' ? you : m.role === 'assistant' ? t.title : error, m.content].join('\n'))
      .join('\n\n');
  };
  const button = 'max-w-full truncate rounded-md border border-danger/40 px-2 py-1 font-medium hover:underline disabled:opacity-60';
  return (
    <div role="alert" className="space-y-1.5 rounded-lg border border-danger-bg bg-danger-bg px-3 py-2 text-danger">
      <p>{[t.sessionSaveFailed, reason, t.sessionSaveRecovery].filter(Boolean).join(lang === 'en' ? ' ' : '')}</p>
      <div className="flex flex-wrap gap-2">
        {!active && (
          <button type="button" className={button} title={session.name} onClick={() => useAgentStore.getState().selectSession(id)}>
            {session.name}
          </button>
        )}
        {hasText && (
          <button type="button" className={button} onClick={() => void copyText(transcript, lang)}>{t.sessionCopyText}</button>
        )}
        <button type="button" className={button} disabled={retrying} onClick={() => void retry()}>
          {t.sessionRetrySave}{retrying ? '…' : ''}
        </button>
      </div>
    </div>
  );
}
