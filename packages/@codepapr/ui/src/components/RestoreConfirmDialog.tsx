import { useLayoutEffect, type ReactNode } from 'react';
import { getTranslation, type Lang } from '../utils/i18n';
import { restoreExecute, type RestoreResult } from '../utils/snapshot';
import { RestorePlanDetails, restoreText, useRestorePlan } from './RestorePlanDetails';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { interruptedBackup, isSnapshotBusy } from '../utils/restoreBackup';
import { withGitRecovery } from './gitRecovery';
import { useGitAction } from './useGitAction';

interface RestoreConfirmDialogProps {
  workspacePath: string;
  targetSha: string;
  targetLabel: string;
  lang: Lang;
  onConfirm: (result: RestoreResult) => void;
  onCancel: () => void;
}

export function restoreError(error: string, lang: Lang): string {
  const tr = restoreText(lang);
  const partial = interruptedBackup(error);
  if (partial) return tr('File restore interrupted. Review the backup before continuing.',
    '文件恢复中断。请先核对操作前的备份。', '檔案還原中斷。請先核對操作前的備份。') + ' ' + partial.detail;
  if (error.includes('SNAPSHOT_BRANCH_CHANGED')) return tr(
    'The branch has changed. Switch back to the original branch before restoring files.',
    '分支已变更。请先切回原分支再恢复文件。', '分支已變更。請先切回原分支再恢復檔案。',
  );
  if (error.includes('SNAPSHOT_HISTORY_CHANGED')) return tr(
    'New commits would be lost. The workspace was left unchanged.',
    '撤销会丢失新提交。工作区未变动。', '撤銷會遺失新提交。工作區未變動。',
  );
  if (error.includes('SNAPSHOT_BACKUP_CHANGED')) return tr(
    'A newer operation replaced this backup. The workspace was left unchanged.',
    '新的操作已替换这次备份，工作区未变动。', '新的操作已替換這次備份，工作區未變動。',
  );
  if (error.includes('SNAPSHOT_WORKSPACE_CHANGED')) return tr(
    'Files changed since this preview. Review the latest changes before trying again.',
    '预览后文件发生了变化。请重新查看受影响的文件后再试。',
    '預覽後檔案發生了變化。請重新查看受影響的檔案後再試。',
  );
  return isSnapshotBusy(error) ? getTranslation(lang).workspaceGitBusy : error;
}

export function RestoreConfirmDialog({ targetLabel, onConfirm, ...props }: RestoreConfirmDialogProps) {
  const { workspacePath, targetSha, lang } = props;
  const tr = restoreText(lang);
  return (
    <RestorePreviewDialog
      {...props}
      title={tr('Restore to checkpoint', '恢复到检查点', '恢復到檢查點')}
      confirm={tr('Confirm Restore', '确认恢复', '確認恢復')}
      request={(state) => withGitRecovery(workspacePath, () => restoreExecute(workspacePath, targetSha, state))}
      onSuccess={(result) => onConfirm(result.error ? { ...result, error: restoreError(result.error, lang) } : result)}
      onFailure={(error) => onConfirm({ ok: false, filesRestored: 0, filesDeleted: 0, backupRef: null, error })}
    >
      <p className="truncate text-xs text-fg-muted" title={targetLabel}>{targetLabel}</p>
    </RestorePreviewDialog>
  );
}

export function MessagesOnlyChoice({
  lang, checked, onChange,
}: { lang: Lang; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-fg">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.currentTarget.checked)} />
      {restoreText(lang)('Conversation only', '仅处理对话', '僅處理對話')}
    </label>
  );
}

interface PreviewProps<T> {
  workspacePath: string;
  /** Conversation-only reset skips the filesystem entirely. */
  targetSha: string | null;
  lang: Lang;
  title: string;
  confirm: string;
  children: ReactNode;
  disabled?: boolean;
  request: (workspaceState?: string) => Promise<T>;
  onSuccess: (result: T) => void;
  onFailure: (message: string) => void;
  onCancel: () => void;
}

export function RestorePreviewDialog<T>(props: PreviewProps<T>) {
  return <Preview key={JSON.stringify([props.workspacePath, props.targetSha])} {...props} />;
}

function Preview<T>({
  workspacePath, targetSha, lang, title, confirm, children, disabled, request, onSuccess, onFailure, onCancel,
}: PreviewProps<T>) {
  const tr = restoreText(lang);
  const preview = useRestorePlan(workspacePath, targetSha);
  const plan = preview && 'plan' in preview ? preview.plan : null;
  const { activeGitActionKey, runGitAction } = useGitAction((error) => onFailure(restoreError(error, lang)));
  const executing = activeGitActionKey !== null;
  const close = () => { if (!executing) onCancel(); };
  const { titleId, dialogProps } = useSettingsDialog(close);
  const { ref } = dialogProps;
  useLayoutEffect(() => {
    if (executing) ref.current?.focus({ preventScroll: true });
  }, [executing, ref]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-overlay" onClick={close}>
      <div
        {...dialogProps}
        aria-busy={executing || (!!targetSha && !preview)}
        className="mx-4 flex max-h-[90vh] w-full max-w-lg flex-col gap-4 rounded-2xl border border-line bg-base p-6 shadow-2xl outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id={titleId} className="text-sm font-semibold text-fg">{title}</h3>
        <div className="space-y-3 overflow-y-auto text-sm text-fg-soft">
          <fieldset className="min-w-0 space-y-3" disabled={executing}>{children}</fieldset>
          {targetSha && !preview && (
            <p role="status" className="text-xs text-fg-muted">
              {tr('Loading restore plan...', '正在计算恢复计划…', '正在計算恢復計劃…')}
            </p>
          )}
          {preview && 'error' in preview && (
            <div role="alert" className="break-words text-xs text-danger">
              <p>{tr('Failed to load plan', '加载计划失败', '載入計劃失敗')}</p>
              <p>{restoreError(preview.error, lang)}</p>
            </div>
          )}
          {plan && <RestorePlanDetails plan={plan} lang={lang} />}
        </div>
        {executing && targetSha && (
          <p role="status" className="text-xs text-fg-muted">
            {tr('Backing up the workspace and restoring files. Large projects can take a while.',
              '正在备份工作区并恢复文件。大型项目可能需要一些时间。',
              '正在備份工作區並還原檔案。大型專案可能需要一些時間。')}
          </p>
        )}
        <div className="flex justify-end gap-3">
          <button
            type="button" onClick={close} disabled={executing}
            className="rounded-lg border border-line px-4 py-2 text-xs text-fg-muted transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {lang === 'en' ? 'Cancel' : '取消'}
          </button>
          {(targetSha === null || plan) && (
            <button
              type="button"
              onClick={() => void runGitAction('restore', () => request(plan?.workspaceState), onSuccess)}
              disabled={executing || disabled}
              className="rounded-lg bg-danger px-4 py-2 text-xs font-medium text-on-danger transition-colors disabled:cursor-not-allowed disabled:opacity-60"
            >
              {executing ? tr('Restoring...', '恢复中…', '恢復中…') : confirm}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
