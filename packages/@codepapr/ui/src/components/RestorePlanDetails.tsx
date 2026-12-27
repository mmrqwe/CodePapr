import { useEffect, useMemo, useState } from 'react';
import { getTranslation, type Lang } from '../utils/i18n';
import { requestGitPreview } from './useGitAction';
import { restorePlan, type FileChange, type RestorePlan } from '../utils/snapshot';

export function restoreText(lang: Lang) {
  return (en: string, simplified: string, traditional: string) =>
    lang === 'en' ? en : lang === 'zh-TW' ? traditional : simplified;
}

type Preview = { plan: RestorePlan } | { error: string } | null;

function validPlan(plan: RestorePlan | null, targetSha: string): plan is RestorePlan {
  const path = (value: unknown) => typeof value === 'string' && value.length > 0;
  const count = (value: number | undefined) => value === undefined || (Number.isSafeInteger(value) && value >= 0);
  return plan?.targetSha === targetSha && (plan.noChanges === undefined || typeof plan.noChanges === 'boolean')
    && (typeof plan.workspaceState === 'string' && plan.workspaceState.trim().length > 0)
    && Array.isArray(plan.filesToRestore) && plan.filesToRestore.every((file) =>
      path(file?.path) && path(file.status) && count(file.additions) && count(file.deletions)
      && (file.oldPath == null || path(file.oldPath)))
    && Array.isArray(plan.filesToDelete) && plan.filesToDelete.every(path)
    && (plan.untrackedToDelete === undefined ||
      (Array.isArray(plan.untrackedToDelete) && plan.untrackedToDelete.every(path)))
    && count(plan.dirtyOverwritten) && count(plan.filesUnchanged);
}

/** Key the dialog by workspace and target. A late plan must never authorize another restore. */
export function useRestorePlan(workspacePath: string, targetSha: string | null) {
  const [preview, setPreview] = useState<Preview>(null);
  useEffect(() => {
    if (!targetSha) return;
    return requestGitPreview(
      () => restorePlan(workspacePath, targetSha),
      (plan) => setPreview(validPlan(plan, targetSha) ? { plan } : { error: '' }),
      (error) => setPreview({ error }),
    );
  }, [workspacePath, targetSha]);
  return preview;
}

const PAGE_SIZE = 60;

export function RestorePlanDetails({ plan, lang }: { plan: RestorePlan; lang: Lang }) {
  const tr = restoreText(lang);
  const [limit, setLimit] = useState(0);
  const { removed, restored } = useMemo(() => {
    // The host includes tracked deletions in both arrays. Display each path once.
    const deleted = new Set(plan.filesToDelete);
    const remaining: FileChange[] = [];
    for (const file of plan.filesToRestore) {
      if (file.status === 'D') deleted.add(file.path);
      else if (!deleted.has(file.path)) remaining.push(file);
    }
    return { removed: [...deleted], restored: remaining };
  }, [plan]);
  const untracked = plan.untrackedToDelete ?? [];
  const total = restored.length + removed.length + untracked.length;
  const dirty = plan.dirtyOverwritten ?? 0;
  const untrackedLabel = tr('Untracked files to delete', '将删除的未跟踪文件', '將刪除的未追蹤檔案');
  const deleteLabel = tr('Files to delete', '将删除的文件', '將刪除的檔案');
  const rows = [
    [tr('Files to restore', '将恢复的文件', '將恢復的檔案'), restored.length, 'text-fg'],
    [deleteLabel, removed.length, 'text-danger'],
    [untrackedLabel, untracked.length, 'text-danger'],
    [tr('Uncommitted changes overwritten', '将覆盖的未提交改动', '將覆蓋的未提交改動'), dirty, 'text-warn'],
    [tr('Unchanged', '未变动', '未變動'), plan.filesUnchanged ?? 0, 'text-fg-muted'],
  ] as const;

  if (plan.noChanges && !total && !dirty) {
    return <p className="text-xs text-fg-muted">{tr(
      'The workspace is already at this checkpoint. The previous backup will be kept.',
      '工作区已处于这个检查点，原备份会保留。', '工作區已處於這個檢查點，原備份會保留。',
    )}</p>;
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="space-y-1.5">
        {rows.map(([label, count, style], index) => count > 0 || index === 0 ? (
          <div key={label} className={style}>{label}: <strong className="font-semibold tabular-nums">{count}</strong></div>
        ) : null)}
      </div>
      {total > 0 && (
        <button
          type="button" aria-expanded={limit > 0}
          className="text-accent-text hover:underline" onClick={() => setLimit(limit ? 0 : PAGE_SIZE)}
        >
          {limit ? tr('Hide', '收起', '收起') : tr('Show details', '查看详情', '查看詳情')}
        </button>
      )}
      {limit > 0 && (
        <div className="max-h-52 space-y-1 overflow-auto rounded-lg border border-line bg-raised p-3 font-mono text-[11px]">
          {untracked.slice(0, limit).map((path) => (
            <div key={'u:' + path} title={untrackedLabel} className="break-all text-danger">D · {tr('Untracked', '未跟踪', '未追蹤')} · {path}</div>
          ))}
          {removed.slice(0, Math.max(0, limit - untracked.length)).map((path) => (
            <div key={'d:' + path} title={deleteLabel} className="break-all text-danger">D {path}</div>
          ))}
          {restored.slice(0, Math.max(0, limit - removed.length - untracked.length)).map((file) => (
            <div key={'r:' + file.path} className="flex gap-2">
              <span className={file.status === 'A' ? 'text-ok' : 'text-warn'}>{file.status}</span>
              <span className="break-all text-fg-soft">{file.oldPath && file.oldPath !== file.path && file.oldPath + ' → '}{file.path}</span>
              {file.lineStatsUnavailable ? (
                <span className="ml-auto shrink-0 text-warn">{getTranslation(lang).workspaceGitStatsUnavailable}</span>
              ) : (file.additions > 0 || file.deletions > 0) && (
                <span className="ml-auto shrink-0 text-fg-muted">+{file.additions} -{file.deletions}</span>
              )}
            </div>
          ))}
          {limit < total && (
            <button type="button" className="font-sans text-accent-text hover:underline" onClick={() => setLimit(limit + PAGE_SIZE)}>
              {tr('Show more', '显示更多', '顯示更多')} ({limit}/{total})
            </button>
          )}
        </div>
      )}
      <p className="leading-relaxed text-warn">
        {tr(
          'The workspace is backed up first. Changes to the listed files may be overwritten. Save any open files before continuing.',
          '执行前会先备份工作区。清单中的文件可能被覆盖，请先保存正在编辑的内容。',
          '執行前會先備份工作區。清單中的檔案可能被覆蓋，請先儲存正在編輯的內容。',
        )}
      </p>
    </div>
  );
}
