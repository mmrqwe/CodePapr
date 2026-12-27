import { withGitRecovery } from './gitRecovery';
import { useEffect, useMemo, useState } from 'react';
import type { GitStatusFile } from '../tools/workspaceToolUtils';
import { getTranslation, type Lang } from '../utils/i18n';
import { isUntrackedGitFile } from '../utils/workspaceGitPanel';
import {
  gitRestoreFiles, gitRestoreFilesPlan, type GitOperationResult, type GitRestoreFilesPlan,
} from '../utils/snapshot';
import { DangerConfirmDialog } from './DangerConfirmDialog';
import { restoreError } from './RestoreConfirmDialog';
import { restoreText } from './RestorePlanDetails';
import { requestGitPreview, useGitAction } from './useGitAction';

interface Props {
  workspacePath: string;
  lang: Lang;
  file: GitStatusFile | null;
  onConfirm: (result: GitOperationResult, affectedPaths: string[]) => void;
  onCancel: () => void;
}

const PAGE_SIZE = 50;

function Paths({ label, files, danger, more }: {
  label: string; files: string[]; danger?: boolean; more: string;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  if (!files.length) return null;
  return (
    <div className="space-y-1 text-xs">
      <p className={danger ? 'font-medium text-danger' : 'font-medium text-fg'}>{label} ({files.length})</p>
      <ul className="max-h-40 space-y-1 overflow-auto rounded-lg border border-line bg-raised px-3 py-2 text-fg">
        {files.slice(0, limit).map((path) => (
          <li key={path} className="whitespace-pre-wrap break-all font-mono text-[11px]">{path}</li>
        ))}
        {limit < files.length && (
          <li><button type="button" onClick={() => setLimit(limit + PAGE_SIZE)}
            className="text-accent-text hover:underline">{more} ({files.length - limit})</button></li>
        )}
      </ul>
    </div>
  );
}

function valid(plan: GitRestoreFilesPlan | null): plan is GitRestoreFilesPlan {
  const path = (value: unknown) => typeof value === 'string' && value.length > 0;
  return !!plan && path(plan.workspaceState) && Array.isArray(plan.filesToRestore)
    && plan.filesToRestore.every(path) && Array.isArray(plan.filesToDelete) && plan.filesToDelete.every(path);
}

export function GitDiscardConfirmDialog({ workspacePath, file, lang, onConfirm, onCancel }: Props) {
  const t = getTranslation(lang);
  const tr = restoreText(lang);
  const [revision, reload] = useState(0);
  const [plan, setPlan] = useState<GitRestoreFilesPlan | null>(null);
  const [failure, setFailure] = useState('');
  const target = useMemo(() => ({
    workspacePath,
    pathspecs: file ? (file.originalPath ? [file.originalPath, file.path] : [file.path]) : null,
    source: null,
    includeUntracked: file ? isUntrackedGitFile(file) : null,
  }), [file, workspacePath]);

  const { activeGitActionKey, runGitAction } = useGitAction((error) => {
    setPlan(null);
    setFailure(restoreError(error, lang) || t.workspaceGitActionFailed);
  });

  useEffect(() => {
    setPlan(null);
    setFailure('');
    return requestGitPreview(
      () => gitRestoreFilesPlan(target),
      (value) => {
        if (valid(value)) setPlan(value);
        else setFailure(restoreText(lang)('Failed to load plan', '加载计划失败', '載入計劃失敗'));
      },
      (error) => setFailure(restoreError(error, lang) || t.workspaceGitActionFailed),
    );
  }, [target, revision, lang, t.workspaceGitActionFailed]);

  const empty = !plan || !(plan.filesToDelete.length || plan.filesToRestore.length);
  const more = tr('Show more', '查看更多', '檢視更多');
  const confirm = () => {
    if (!plan || empty) return;
    void runGitAction('discard', () => withGitRecovery(workspacePath, () => gitRestoreFiles(target, plan.workspaceState)), (result) => {
      if (!result.ok && !result.backupRef) throw new Error(result.message);
      onConfirm(result, [...plan.filesToRestore, ...plan.filesToDelete]);
    });
  };

  return (
    <DangerConfirmDialog
      title={file ? t.workspaceGitDiscardFileConfirmTitle : t.workspaceGitDiscardConfirmTitle}
      warning={!file ? t.workspaceGitDiscardConfirmWarning : isUntrackedGitFile(file)
        ? t.workspaceGitDiscardFileConfirmUntracked : t.workspaceGitDiscardFileConfirmTracked}
      confirmLabel={file ? t.workspaceGitDiscardFileConfirmAction : t.workspaceGitDiscardConfirmAction}
      cancelLabel={t.cancel} confirmDisabled={empty} executing={!!activeGitActionKey}
      executingLabel={t.workspaceGitRestoreRunning} onConfirm={confirm} onCancel={onCancel}
    >
      {failure ? (
        <div role="alert" className="space-y-2 text-xs text-danger">
          <p>{failure}</p>
          <button type="button" onClick={(event) => {
            event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
            reload(revision + 1);
          }}
            className="text-accent-text hover:underline">{tr('Retry', '重试', '重試')}</button>
        </div>
      ) : !plan ? (
        <p role="status" className="text-xs text-fg-muted">
          {tr('Checking affected files…', '正在检查受影响的文件…', '正在檢查受影響的檔案…')}
        </p>
      ) : empty ? (
        <p role="status" className="text-xs text-fg-muted">
          {tr('No files would change.', '没有需要处理的文件。', '沒有需要處理的檔案。')}
        </p>
      ) : (
        <div className="space-y-2">
          <Paths label={tr('Files to delete', '将删除的文件', '將刪除的檔案')} files={plan.filesToDelete} more={more} danger />
          <Paths label={tr('Files to restore', '将恢复的文件', '將恢復的檔案')} files={plan.filesToRestore} more={more} />
        </div>
      )}
    </DangerConfirmDialog>
  );
}
