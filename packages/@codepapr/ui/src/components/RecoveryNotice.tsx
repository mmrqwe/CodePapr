import { useState } from 'react';
import { useAgentStore, type PendingRestoreUndo } from '../store/agentStore';
import type { Lang } from '../utils/i18n';
import { RestorePreviewDialog, restoreError } from './RestoreConfirmDialog';
import { restoreText } from './RestorePlanDetails';

/** Shared by Git and chat. This entry contains only the files as they were
 *  before the interrupted operation. Any earlier undo stays below it. */
export function RecoveryNotice({ lang }: { lang: Lang }) {
  const entry = useAgentStore((s) => {
    const top = s._pendingRestoreUndos.at(-1);
    return top?.interrupted && top.workspacePath === s.workspacePath ? top : undefined;
  });
  return entry?.backupSha && entry.sessionId === null
    ? <ActiveRecovery key={entry.workspacePath + entry.backupSha} lang={lang} entry={entry} backupSha={entry.backupSha} />
    : null;
}

function ActiveRecovery({ lang, entry, backupSha }: { lang: Lang; entry: PendingRestoreUndo; backupSha: string }) {
  const busy = useAgentStore((s) => s.isLoading || s._restoringConversation || s.sessionMessagesLoading);
  const [preview, setPreview] = useState(false);
  const [keep, setKeep] = useState(false);
  const [failure, setFailure] = useState('');
  const tr = restoreText(lang);
  const { workspacePath } = entry;
  const title = tr('Recover files from backup', '从备份恢复文件', '從備份還原檔案');
  const close = () => { setPreview(false); setKeep(false); };
  const fail = (message: string) => { setFailure(restoreError(message, lang)); close(); };
  return (
    <>
      <section role="alert" className="flex shrink-0 items-center gap-3 border-b border-warn-bg bg-warn-bg px-3 py-2 text-xs text-warn">
        <span className="min-w-0 flex-1 break-words">
          {tr('File restore interrupted. Previous backup', '文件恢复中断。操作前的备份', '檔案還原中斷。操作前的備份')}
          {' '}<code title={backupSha}>{backupSha.slice(0, 10)}</code>
          {failure && <span className="block [overflow-wrap:anywhere]">{failure}</span>}
        </span>
        <button type="button" className="shrink-0 rounded border border-current px-2 py-1 disabled:opacity-50"
          disabled={busy} onClick={() => { setFailure(''); setPreview(true); }}>
          {tr('Review backup', '查看备份', '檢視備份')}
        </button>
      </section>
      {preview && (
        <RestorePreviewDialog
          workspacePath={workspacePath} targetSha={keep ? null : backupSha} lang={lang}
          title={title}
          confirm={keep ? tr('Keep current files', '保留当前文件', '保留目前檔案')
            : tr('Restore backup', '恢复备份', '還原備份')}
          disabled={busy}
          onCancel={close} onFailure={fail}
          request={async (workspaceState) => {
            const state = useAgentStore.getState();
            if (state._pendingRestoreUndos.at(-1) !== entry) return { ok: false, message: 'SNAPSHOT_BACKUP_CHANGED' };
            if (!keep) return state.undoConversationReset({ entry, workspaceState });
            state.dismissRestoreUndo();
            return { ok: true };
          }}
          onSuccess={(result) => result.ok ? close() : fail(result.message ?? '')}
        >
          <p>{tr(
            'The backup covers the whole project. Review any files edited since the interruption. Messages will stay unchanged.',
            '备份覆盖整个项目。请核对中断后编辑过的文件，对话不会改变。',
            '備份涵蓋整個專案。請核對中斷後編輯過的檔案，對話不會改變。',
          )}</p>
          <label className="flex cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" checked={keep} onChange={(event) => setKeep(event.currentTarget.checked)} />
            {tr('Keep current files and remove this recovery entry.', '保留当前文件并移除此恢复记录。', '保留目前檔案並移除此還原記錄。')}
          </label>
        </RestorePreviewDialog>
      )}
    </>
  );
}
