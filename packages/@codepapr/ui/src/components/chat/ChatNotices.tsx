import { memo, useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { UnsavedHistory } from './UnsavedHistory';
import { useAgentStore } from '../../store/agentStore';
import { getTranslation, type Lang } from '../../utils/i18n';
import type { UndoTarget } from './ChatUndoDialog';
import type { ChatNotice } from './ChatResetDialog';

function HistoryError({ lang }: { lang: Lang }) {
  const [status, setStatus] = useState<'idle' | 'busy' | 'failed'>('idle');
  const busy = useRef(false);
  const retry = async () => {
    if (busy.current) return;
    busy.current = true;
    setStatus('busy');
    try {
      setStatus(await useAgentStore.getState().retryLoadSessionMessages() ? 'idle' : 'failed');
    } catch {
      setStatus('failed');
    } finally {
      busy.current = false;
    }
  };
  const en = lang === 'en';
  const tw = lang === 'zh-TW';
  return (
    <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-danger-bg bg-danger-bg px-3 py-2 text-danger">
      <span>
        {en ? 'Session history failed to load. Some messages may be missing.'
          : tw ? '會話歷史載入失敗，目前顯示的內容可能不完整。' : '会话历史加载失败，当前显示的内容可能不完整。'}
        {status === 'failed' && (en ? ' Reload failed.' : tw ? '重新載入失敗。' : '重新加载失败。')}
      </span>
      <button
        type="button" disabled={status === 'busy'} onClick={() => void retry()}
        className="shrink-0 rounded-md border border-danger/40 px-2 py-0.5 font-medium hover:bg-danger-bg disabled:opacity-60"
      >
        {status === 'busy'
          ? en ? 'Retrying…' : tw ? '重試中…' : '重试中…'
          : getTranslation(lang).onboardingRetry}
      </button>
    </div>
  );
}

interface Props {
  lang: Lang;
  historyFailed: boolean;
  notice: ChatNotice | null;
  setNotice: (next: ChatNotice | null) => void;
  onUndo: (target: UndoTarget) => void;
}

/** Leave room for all warnings instead of covering history and each other. */
export const ChatNotices = memo(function ChatNotices({ lang, historyFailed, notice, setNotice, onUndo }: Props) {
  const undo = useAgentStore((s) => notice?.undo ? s._pendingRestoreUndos.at(-1) : undefined);
  const busy = useAgentStore((s) => !!(undo || s._gitReadyError) && (s.isLoading || s._restoringConversation || s.sessionMessagesLoading));
  const failed = useStore(useAgentStore((s) => s._saveBaseline.writes.errors));
  const failedId = useAgentStore((s) => {
    if (!failed.size) return;
    if (s.activeSessionId && failed.has(s.activeSessionId)) return s.activeSessionId;
    return s.sessions.find((session) => failed.has(session.id))?.id;
  });
  const persistence = useAgentStore((s) => s._persistenceError);
  const unavailable = useAgentStore((s) => !s._gitReady && s._gitReadyError);
  const checkpoint = useAgentStore((s) => s._gitReady && s._checkpointError);
  const en = lang === 'en';
  const tw = lang === 'zh-TW';

  useEffect(() => {
    if (notice?.kind !== 'success' || notice.undo) return;
    const timeout = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [notice, setNotice]);

  if (!notice && !historyFailed && !failedId && !persistence && !unavailable && !checkpoint) return null;
  return (
    <div data-chat-notices className="max-h-[30%] shrink-0 space-y-1.5 overflow-y-auto break-words px-4 pt-2 text-xs [overflow-wrap:anywhere]">
      {persistence && (
        <div role="alert" className="rounded-lg border border-danger-bg bg-danger-bg px-3 py-2 text-danger">
          {en ? 'Save failed. Unsaved changes may be lost on restart.'
            : tw ? '儲存失敗，重新啟動後可能遺失尚未儲存的變更。' : '保存失败，重启后可能丢失尚未保存的更改。'} {persistence}
        </div>
      )}
      {failedId && <UnsavedHistory key={failedId} id={failedId} issue={failed.get(failedId)!} lang={lang} />}
      {historyFailed && <HistoryError lang={lang} />}
      {(unavailable || checkpoint) && (
        <div role="status" className="rounded-lg border border-warn-bg bg-warn-bg px-3 py-2 text-warn">
          {unavailable
            ? en ? 'Code reset unavailable.' : tw ? '程式碼重設不可用。' : '代码重置不可用。'
            : en ? 'Code snapshot failed.' : tw ? '程式碼快照建立失敗。' : '代码快照创建失败。'} {unavailable || checkpoint}
          {unavailable && (
            <button
              type="button" disabled={busy}
              className="ml-1 rounded px-1 font-semibold underline disabled:opacity-50"
              onClick={() => {
                const state = useAgentStore.getState();
                void state._ensureWorkspaceGitReady(state.workspacePath);
              }}
            >
              {en ? 'Retry file history' : tw ? '重新載入檔案歷史' : '重新加载文件历史'}
            </button>
          )}
        </div>
      )}
      {notice && (
        <div
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={'flex items-center justify-between gap-2 rounded-lg border px-3 py-1.5 ' +
            (notice.kind === 'success' ? 'border-ok-bg bg-ok-bg text-ok' : 'border-danger-bg bg-danger-bg text-danger')}
        >
          <span className="flex-1">{notice.text}</span>
          {undo && (
            <button
              type="button" title="/undo" className="shrink-0 rounded px-1 font-semibold hover:underline disabled:opacity-50"
              disabled={busy} onClick={() => onUndo({ entry: undo })}
            >
              {en ? 'Undo reset' : tw ? '撤銷重設' : '撤销重置'}
            </button>
          )}
          <button
            type="button" aria-label={getTranslation(lang).toastDismiss}
            className="shrink-0 rounded px-1.5 text-base leading-5 hover:bg-raised" onClick={() => setNotice(null)}
          >×</button>
        </div>
      )}
    </div>
  );
});
