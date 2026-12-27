import { useState } from 'react';
import { useAgentStore, type PendingRestoreUndo } from '../../store/agentStore';
import { getTranslation, type Lang } from '../../utils/i18n';
import { MessagesOnlyChoice, RestorePreviewDialog, restoreError } from '../RestoreConfirmDialog';
import { restoreText } from '../RestorePlanDetails';
import type { ChatNotice } from './ChatResetDialog';
import type { useSessionDraft } from './useSessionDraft';

export type UndoTarget = { entry: PendingRestoreUndo; command?: string };

interface Props {
  target: UndoTarget;
  draft: ReturnType<typeof useSessionDraft>;
  lang: Lang;
  disabled: boolean;
  onClose: (notice?: ChatNotice) => void;
}

export function ChatUndoDialog({ target, lang, disabled, draft, onClose }: Props) {
  const tr = restoreText(lang);
  const { entry, command } = target;
  const { sessionId, workspacePath, filesRestored, backupSha } = entry;
  const name = useAgentStore((s) => s.sessions.find((item) => item.id === sessionId)?.name);
  const other = useAgentStore((s) => sessionId !== null && s.activeSessionId !== sessionId);
  const count = entry.truncatedMessages.length;
  const [messagesOnly, setMessagesOnly] = useState(false);
  const restoreFiles = filesRestored && !messagesOnly;
  const missing = restoreFiles && !backupSha;

  async function request(workspaceState?: string) {
    const result = await useAgentStore.getState().undoConversationReset({ entry, workspaceState, messagesOnly });
    if (result.ok && command) {
      draft.updateDraft((state) => state.draft === command ? { ...state, draft: '' } : state);
    }
    return result;
  }

  function failed(message?: string) {
    const text = message === 'preview-changed'
      ? tr('The latest reset has changed. Preview it again.', '最近的重置记录已变化，请重新预览。', '最近的重設記錄已變化，請重新預覽。')
      : tr('Could not undo the reset.', '无法撤销重置。', '無法撤銷重設。') + ' ' + restoreError(message ?? '', lang);
    onClose({ kind: 'error', text });
  }

  return (
    <RestorePreviewDialog
      workspacePath={workspacePath} targetSha={restoreFiles ? backupSha || null : null} lang={lang}
      title={tr('Undo reset', '撤销重置', '撤銷重設')}
      confirm={tr('Confirm undo', '确认撤销', '確認撤銷')} disabled={disabled || missing}
      request={request} onFailure={failed} onCancel={() => onClose()}
      onSuccess={(result) => {
        if (!result.ok) return failed(result.message);
        if (result.unsaved) return onClose({ kind: 'error', text: getTranslation(lang).sessionHistoryUnsaved });
        onClose({ kind: 'success', text: tr('Reset undone.', '已撤销重置。', '已撤銷重設。') });
      }}
    >
      {other && <p className="text-warn">{tr(
        'The latest reset belongs to another session.', '最近一次重置属于另一个会话。', '最近一次重設屬於另一個會話。',
      )}</p>}
      {sessionId && (
        <p className="break-words">
          <strong>{name || sessionId}</strong> · {tr(
            `Restore ${count} messages. Existing messages will be kept.`,
            `恢复 ${count} 条消息，保留现有消息。`,
            `恢復 ${count} 條訊息，保留現有訊息。`,
          )}
        </p>
      )}
      {sessionId && filesRestored && (
        <MessagesOnlyChoice lang={lang} checked={messagesOnly} onChange={setMessagesOnly} />
      )}
      {messagesOnly && <p className="text-xs text-warn">{tr(
        'Files will stay as they are. This reset will be removed from the undo list.',
        '文件保持不变。这次重置将从撤销列表中移除。', '檔案保持不變。這次重設將從撤銷清單中移除。',
      )}</p>}
      {missing && <p role="alert" className="text-danger">{tr(
        'The backup cannot be verified. No files have been changed.',
        '无法核实备份，文件未改动。', '無法核實備份，檔案未改動。',
      )}</p>}
      {!filesRestored && <p className="text-xs text-fg-muted">{tr(
        'This reset only affected the conversation. Files will stay as they are.',
        '这次重置只影响对话，文件保持不变。', '這次重設只影響對話，檔案保持不變。',
      )}</p>}
    </RestorePreviewDialog>
  );
}
