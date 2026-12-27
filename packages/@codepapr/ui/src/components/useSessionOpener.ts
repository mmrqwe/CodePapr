import { useCallback, useEffect, useState } from 'react';
import { getActiveWorkspaceRevision, useAgentStore } from '../store/agentStore';
import { toast } from '../store/toastStore';

interface Request {
  id: string;
  revision: number;
  trigger?: HTMLButtonElement;
}

/** Selecting a session updates the sidebar immediately, before its disk read settles.
 * Keep the current preview until the requested conversation is ready to display. */
export function useSessionOpener(onOpenChat?: () => void) {
  const [request, setRequest] = useState<Request>();
  const loading = useAgentStore(s => request?.id === s.activeSessionId && s.sessionMessagesLoading);

  useEffect(() => {
    if (!request || (onOpenChat && loading)) return;
    setRequest(undefined);
    const state = useAgentStore.getState();
    if (!onOpenChat || request.revision !== getActiveWorkspaceRevision() || request.id !== state.activeSessionId
      || state._restoringConversation || (request.trigger && request.trigger !== document.activeElement)) return;
    if (state._messageLoadFailedSessions[request.id]) {
      const lang = state.settings.lang;
      toast.error(lang === 'en' ? 'Could not load the conversation. Select the session again to retry.'
        : lang === 'zh-TW' ? '無法載入對話。請再次選取會話以重試。' : '无法加载对话，请再次选择该会话重试。');
      return;
    }
    onOpenChat();
  }, [loading, onOpenChat, request]);

  const open = useCallback((button: HTMLButtonElement, id?: string) => {
    const before = useAgentStore.getState();
    if (before._restoringConversation) return;
    if (id) before.selectSession(id);
    else before.newSession();
    const current = useAgentStore.getState();
    const active = current.activeSessionId;
    if (!onOpenChat || !active || (id ? active !== id : active === before.activeSessionId)) return;
    if (current._messageLoadFailedSessions[active] && !current.sessionMessagesLoading) {
      void current.retryLoadSessionMessages();
    }
    setRequest({
      id: active, revision: getActiveWorkspaceRevision(),
      trigger: document.activeElement === button ? button : undefined,
    });
  }, [onOpenChat]);

  return { open, pendingId: loading ? request?.id : undefined };
}
