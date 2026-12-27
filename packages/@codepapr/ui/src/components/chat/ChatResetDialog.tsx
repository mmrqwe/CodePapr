import { useState } from 'react';
import { useAgentStore, type ResetToMessageResult, type UIMessage } from '../../store/agentStore';
import { getTranslation, type Lang } from '../../utils/i18n';
import { answeredQuestionBefore } from '../../utils/planMode';
import { MessagesOnlyChoice, RestorePreviewDialog, restoreError } from '../RestoreConfirmDialog';
import { restoreText } from '../RestorePlanDetails';
import type { useSessionDraft } from './useSessionDraft';

export interface ChatResetTarget {
  message: UIMessage;
  targetSha: string | null;
}

export type ChatNotice = { kind: 'error' | 'success'; text: string; undo?: boolean };

function resultNotice(result: ResetToMessageResult, lang: Lang): ChatNotice {
  const tr = restoreText(lang);
  if (result.ok) {
    if (result.unsaved) return { kind: 'error', undo: true, text: getTranslation(lang).sessionHistoryUnsaved };
    const { messagesRemoved: messages, filesChanged: files } = result;
    return result.codeReset === 'none' ? {
      kind: 'success', undo: true,
      text: tr(
        `Conversation reset · ${messages} messages removed · files unchanged`,
        `对话已重置，移除 ${messages} 条消息。文件未变动。`,
        `對話已重設，移除 ${messages} 條訊息。檔案未變動。`,
      ),
    } : {
      kind: 'success', undo: true,
      text: tr(
        `Reset complete · ${messages} messages removed · ${files} files changed`,
        `重置完成，移除 ${messages} 条消息，变更 ${files} 个文件。`,
        `重設完成，移除 ${messages} 條訊息，變更 ${files} 個檔案。`,
      ),
    };
  }
  let text: string;
  switch (result.reason) {
    case 'message-not-found':
      text = tr('Message no longer available.', '消息已不可用。', '訊息已不可用。');
      break;
    case 'turn-running':
      text = tr('Stop the active turn before resetting.', '请先停止当前回合再重置。', '請先停止目前回合再重設。');
      break;
    case 'preview-changed':
      text = tr('The checkpoint changed. Preview it again.', '检查点已变动，请重新预览。', '檢查點已變動，請重新預覽。');
      break;
    case 'git-failed':
      text = tr('Could not reset files. Conversation unchanged.', '文件重置失败，对话未变更。', '檔案重設失敗，對話未變更。');
      if (result.error) text += ' ' + restoreError(result.error, lang);
      break;
  }
  return { kind: 'error', text };
}

interface Props {
  target: ChatResetTarget;
  draft: ReturnType<typeof useSessionDraft>;
  lang: Lang;
  workspacePath: string;
  sessionId: string;
  disabled: boolean;
  onClose: (notice?: ChatNotice) => void;
}

export function ChatResetDialog({ target, draft, lang, workspacePath, sessionId, disabled, onClose }: Props) {
  const { targetSha, message } = target;
  const reopensQuestion = useAgentStore((s) => !!answeredQuestionBefore(
    s.messages, s.messages.findIndex((item) => item.id === message.id),
  ));
  const [messagesOnly, setMessagesOnly] = useState(false);
  const restoreFiles = !!targetSha && !messagesOnly;
  const ready = useAgentStore((state) => state._gitReady);
  const tr = restoreText(lang);
  const files = message.attachedFiles?.map((file) => file.name).join(', ');

  async function request(workspaceState?: string): Promise<ResetToMessageResult> {
    const current = useAgentStore.getState();
    if (current.workspacePath !== workspacePath || current.activeSessionId !== sessionId) {
      return { ok: false, reason: 'preview-changed' };
    }
    const result = await current.resetToMessage(message.id, { sessionId, targetSha, workspaceState, messagesOnly });
    // The user may have switched sessions while files were restored. The bound
    // draft still belongs to the original session and rejects stale workspaces.
    // A generated approval label is not a new user instruction. Reopen the
    // question without replacing an unrelated pending message.
    if (result.ok && !result.reopenedQuestion) {
      draft.replaceAfterReset(result.restoredInput, result.restoredImages);
    }
    return result;
  }

  return (
    <RestorePreviewDialog
      workspacePath={workspacePath} targetSha={restoreFiles ? targetSha : null} lang={lang}
      title={restoreFiles
        ? tr('Reset files and conversation', '重置文件和对话', '重設檔案和對話')
        : tr('Reset conversation', '重置对话', '重設對話')}
      confirm={tr('Reset', '重置', '重設')} disabled={disabled || (restoreFiles && !ready)} request={request}
      onSuccess={(result) => onClose(resultNotice(result, lang))}
      onFailure={(text) => onClose({ kind: 'error', text })}
      onCancel={() => onClose()}
    >
      {message.content && <blockquote className="line-clamp-2 break-words border-l-2 border-line-strong pl-3 text-xs text-fg-muted">{message.content.slice(0, 240)}</blockquote>}
      <p>{reopensQuestion ? tr(
        'This reply and later messages will be removed. Choose an answer again. Your current draft will be kept.',
        '这条回复和后续消息将被移除。请重新回答该问题。当前草稿会保留。',
        '這則回覆和後續訊息將被移除。請重新回答該問題。目前的草稿會保留。',
      ) : tr(
        'This message will return to the input. It and all later messages will be removed from the conversation.',
        '这条消息将回填到输入框，对话中将移除这条消息及后续内容。',
        '這條訊息將回填到輸入框，對話中將移除這條訊息及後續內容。',
      )}</p>
      {targetSha && <MessagesOnlyChoice lang={lang} checked={messagesOnly} onChange={setMessagesOnly} />}
      {targetSha && messagesOnly && <p className="text-xs text-fg-muted">
        {tr('Files will stay as they are.', '文件保持不变。', '檔案保持不變。')}
      </p>}
      {!targetSha && <p className="text-xs text-fg-muted">{tr(
        'This message has no code snapshot. Files will stay as they are.',
        '这条消息没有代码快照，文件保持不变。',
        '這條訊息沒有程式碼快照，檔案保持不變。',
      )}</p>}
      {files && <p className="break-words text-xs text-warn">
        {tr('Reattach these files before sending', '如需发送原附件，请重新添加', '如需傳送原附件，請重新新增')} · {files}
      </p>}
    </RestorePreviewDialog>
  );
}
