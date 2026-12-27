import { useCallback, useEffect, useState } from 'react';
import type { GitHistoryEntry } from '@codepapr/common';
import type { GitStatusFile } from '../tools/workspaceToolUtils';
import type { GitFileSelection } from '../utils/workspaceGitPanel';
import { useAgentStore } from '../store/agentStore';
import {
  snapshotEnsure, gitCommit, gitBranchCheckout, type GitOperationResult, type RestoreResult,
} from '../utils/snapshot';
import { getTranslation, type Lang } from '../utils/i18n';
import { interruptedBackup, isSnapshotBusy } from '../utils/restoreBackup';
import { undoGitRecovery } from './gitRecovery';
import { RestoreConfirmDialog, RestorePreviewDialog, restoreError } from './RestoreConfirmDialog';
import { restoreText } from './RestorePlanDetails';
import { GitDiscardConfirmDialog } from './GitDiscardConfirmDialog';
import { useGitAction } from './useGitAction';
import { useWorkspaceGitDiffs } from './useWorkspaceGitDiffs';
import { GitChangedFiles } from './git/GitChangedFiles';
import { GitCommitForm } from './git/GitCommitForm';
import { GitPanelHeader } from './git/GitPanelHeader';
import { GitTabs } from './git/GitTabs';
import { GitHistoryList } from './git/GitHistoryList';
import { GitReadError } from './git/GitReadError';
import { useGitSelection } from './git/useGitSelection';
import { useGitOverview } from './git/useGitOverview';

export interface WorkspaceGitPanelProps {
  workspacePath: string;
  lang?: Lang;
  selectedPath?: string | null;
  selectedGitFile?: GitFileSelection | null;
  onSelectPath?: (path: string) => void;
  onSelectGitFile?: (selection: GitFileSelection | null) => void;
  onRefreshGitFile?: (selection: GitFileSelection | null) => void;
  /**
   * 打开代码审查面板，对比指定的两个 git ref。
   * 用法：
   *   - 与当前对比：`{ baseRef: <commit-sha>, headRef: 'WORKTREE' }`
   *   - 与上一次对比：`{ baseRef: <commit-sha>~1, headRef: <commit-sha> }`
   */
  onOpenCommitReview?: (scope: { baseRef: string; headRef: string }) => void;
  isExpanded?: boolean;
  onExpandedChange?: (next: boolean) => void;
}

export function WorkspaceGitPanel(props: WorkspaceGitPanelProps) {
  const [expanded, setExpanded] = useState(false);
  // 仅展开状态可以跨项目保留。工作区切换时同步丢弃选择、待确认操作和旧的撤销入口。
  return (
    <WorkspaceGitView
      key={props.workspacePath}
      {...props}
      isExpanded={props.isExpanded ?? expanded}
      onExpandedChange={(next) => {
        if (props.isExpanded === undefined) setExpanded(next);
        props.onExpandedChange?.(next);
      }}
    />
  );
}

function WorkspaceGitView(props: WorkspaceGitPanelProps) {
  const { workspacePath, lang, selectedPath, onSelectPath, onSelectGitFile, onOpenCommitReview, isExpanded } = props;
  const t = getTranslation(lang);
  const { summaries, expandedGitDiffKey, clearGitFileDiffs, toggleGitFileDiff } = useWorkspaceGitDiffs(workspacePath);
  const {
    gitStatus, gitBranches, branchError, isLoading, statusBusy, refreshGit, gitCopyState, setGitCopyState,
    historyEntries, historyLoading, historyError, historyLimit, setHistoryLimit, setRetry,
  } = useGitOverview(props, clearGitFileDiffs);
  const [gitActionMessage, setGitActionMessage] = useState('');
  const { activeGitActionKey, runGitAction } = useGitAction((message) => {
    setGitActionMessage(isSnapshotBusy(message) ? t.workspaceGitBusy : message || t.workspaceGitActionFailed);
  });
  const isInitializingGit = activeGitActionKey === 'initialize';
  // N8：历史回退的确认目标（RestoreConfirmDialog 打开时非空）与撤销入口。
  const [restoreTarget, setRestoreTarget] = useState<GitHistoryEntry | null>(null);
  // 回退时创建的备份快照 SHA：撤销时传给 restore_undo 校验 BACKUP_REF
  // 未被其它破坏性操作覆盖（所有破坏性操作共用同一个 BACKUP_REF）。
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [undoBackupSha, setUndoBackupSha] = useState<string | null>(null);
  const [branchName, setBranchName] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [selectedHistoryHash, setSelectedHistoryHash] = useState<string | null>(null);
  const [discardConfirm, setDiscardConfirm] = useState<
    { kind: 'all' } | { kind: 'file'; file: GitStatusFile } | null
  >(null);
  const discardFile = useCallback((file: GitStatusFile) => setDiscardConfirm({ kind: 'file', file }), []);
  const selection = useGitSelection(gitStatus);
  const {
    visible: visibleChangedFiles, selected: selectedChangedFiles, total: changedCount,
    hidden: hiddenChangedCount,
  } = selection;
  const selectedHistoryEntry = historyEntries.find((entry) => entry.hash === selectedHistoryHash) ?? null;


  useEffect(() => {
    if (selectedHistoryHash && !selectedHistoryEntry && !historyLoading) setSelectedHistoryHash(null);
  }, [historyLoading, selectedHistoryHash, selectedHistoryEntry]);

  function queueGitRefresh(message: string): void {
    setGitActionMessage(message);
    refreshGit();
  }

  function initializeGitRepository() {
    if (!workspacePath) return;
    setGitActionMessage('');
    return runGitAction('initialize', () => snapshotEnsure(workspacePath), (result) => {
      if (!result.ready) throw new Error(result.error ?? t.workspaceGitUnavailable);
      queueGitRefresh(result.rebuilt ? t.workspaceGitRebuilt : t.workspaceGitInitDone);
    });
  }

  function commitGitChanges() {
    const trimmedMessage = commitMessage.trim();
    if (!trimmedMessage || selectedChangedFiles.length === 0) {
      setGitActionMessage(trimmedMessage ? t.workspaceGitCommitNoSelection : t.workspaceGitCommitMessageRequired);
      return;
    }
    // 重命名要把两个路径都传给选择性提交，才能从原树移除旧路径。
    const paths = selectedChangedFiles.flatMap((file) =>
      file.originalPath ? [file.originalPath, file.path] : [file.path]
    );
    setGitActionMessage('');
    return runGitAction('commit', () => gitCommit(workspacePath, trimmedMessage, false, paths, false), (result) => {
      if (!result.ok) throw new Error(result.message);
      setCommitMessage((current) => current === commitMessage ? '' : current);
      selection.reset();
      queueGitRefresh(t.workspaceGitCommitDone);
    });
  }

  function checkoutGitBranch(existing?: string) {
    const name = existing ?? branchName.trim();
    if (!name) {
      setGitActionMessage(t.workspaceGitBranchNameRequired);
      return;
    }
    if (existing && name === gitStatus?.branch) return;
    setGitActionMessage('');
    const startPoint = existing ? undefined : selectedHistoryEntry?.hash;
    const checkout = () => gitBranchCheckout(workspacePath, name, false, !existing, startPoint);
    return runGitAction('branch-checkout', checkout, (result) => {
      if (!result.ok) {
        refreshGit();
        throw new Error(result.message);
      }
      if (!existing) setBranchName((current) => current === branchName ? '' : current);
      queueGitRefresh(`${t.workspaceGitBranchDonePrefix} ${name}`);
      useAgentStore.getState().noteWorkspaceMutation();
    });
  }

  function applyDiscardResult(result: GitOperationResult, mutationPaths: string[]): void {
    setDiscardConfirm(null);
    if (!result.ok && interruptedBackup(result.message)) {
      queueGitRefresh(restoreError(result.message, lang ?? 'zh-CN'));
      return;
    }
    const msgs = [result.ok ? t.workspaceGitRestoreDone : result.message || t.workspaceGitActionFailed];
    if (result.backupRef) {
      msgs.push(`${t.workspaceGitBackupBranchSavedPrefix} ${result.backupRef.slice(0, 7)}`);
    }
    queueGitRefresh(msgs.join(' · '));
    useAgentStore.getState().noteWorkspaceMutation(mutationPaths);
    setUndoBackupSha(result.backupRef);
  }

  /** RestoreConfirmDialog 确认后的执行结果处理：刷新 git 状态、bump mutation
   *  （N4）、并提供 restore_undo 撤销入口（N8）。 */
  function handleRestoreConfirmed(result: RestoreResult): void {
    const entry = restoreTarget;
    setRestoreTarget(null);
    if (!result.ok) {
      if (result.backupSha) refreshGit();
      setGitActionMessage(result.error || t.workspaceGitActionFailed);
      return;
    }
    if (result.noChanges) {
      setGitActionMessage(restoreText(lang ?? 'zh-CN')(
        'Already at this checkpoint.', '工作区已处于这个检查点。', '工作區已處於這個檢查點。',
      ));
      return;
    }
    const msgs: string[] = [];
    if (entry) {
      msgs.push(`${t.workspaceGitResetDonePrefix} ${entry.shortHash}`);
    }
    if (result.backupRef) {
      msgs.push(`${t.workspaceGitBackupBranchSavedPrefix} ${result.backupRef}`);
    }
    if (result.filesRestored > 0) {
      const restoredPrefix = t.workspaceGitRestoredPrefix || (lang === 'en' ? 'Restored' : '恢复了');
      const filesUnit = t.workspaceGitFilesUnit || (lang === 'en' ? 'files' : '个文件');
      msgs.push(`${restoredPrefix} ${result.filesRestored} ${filesUnit}`);
    }
    queueGitRefresh(msgs.join(' · '));
    useAgentStore.getState().noteWorkspaceMutation();
    setUndoBackupSha(result.backupRef ? result.backupSha ?? null : null);
  }

  return (
    <section className="flex min-h-0 flex-col overflow-hidden border-t border-line bg-base">
      <GitPanelHeader
        lang={lang} count={changedCount} branch={gitStatus?.branch}
        expanded={!!isExpanded} onToggle={() => props.onExpandedChange?.(!isExpanded)}
        disabled={isLoading || activeGitActionKey !== null} onRefresh={workspacePath ? refreshGit : undefined}
      />
      {isExpanded && statusBusy && <GitReadError message={t.workspaceGitBusy} lang={lang} retry={refreshGit} />}
      {isExpanded && !gitStatus?.isRepo && !statusBusy && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 py-2 scrollbar-thin">
          {!workspacePath && (
            <div className="rounded-xl border border-line bg-base px-3 py-3 text-xs leading-relaxed text-fg-muted">
              {t.projectEmptyDesc}
            </div>
          )}

          {workspacePath && isLoading && (
            <div className="text-xs text-fg-muted">{t.workspaceGitLoading}</div>
          )}

          {workspacePath && !isLoading && !gitStatus && (
            <div className="text-xs text-fg-muted">{t.workspaceInsightsUnavailable}</div>
          )}

          {gitStatus && !gitStatus.available && (
            <div className="text-xs leading-relaxed text-fg-muted">
              {gitStatus.message || t.workspaceGitUnavailable}
            </div>
          )}

          {gitStatus && gitStatus.available && !gitStatus.isRepo && (
            <div className="space-y-2 rounded-xl border border-line bg-base px-3 py-3">
              <div className="text-xs leading-relaxed text-fg-muted">
                {gitStatus.message || t.workspaceGitNotRepo}
              </div>
              <div className="text-[11px] leading-relaxed text-fg-muted">{t.workspaceGitInitHint}</div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void initializeGitRepository()}
                  disabled={isInitializingGit}
                  className="rounded-md border border-accent-soft px-2 py-1 text-[11px] text-accent-text transition-colors hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {isInitializingGit ? t.workspaceGitInitRunning : t.workspaceGitInitRepo}
                </button>
                {gitActionMessage && (
                  <span className="text-[11px] text-fg-muted">{gitActionMessage}</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {isExpanded && gitStatus?.isRepo && (
        <>
          {(gitActionMessage || undoBackupSha) && (
            <div className="flex max-h-[30%] shrink-0 flex-wrap items-center gap-1 overflow-y-auto border-y border-line px-2 py-1 text-[11px]">
              {gitActionMessage && (
                <>
                  <span role="status" className="min-w-0 flex-1 text-fg-soft [overflow-wrap:anywhere]">{gitActionMessage}</span>
                  <button type="button" aria-label={t.toastDismiss} onClick={() => setGitActionMessage('')}
                    className="rounded px-1.5 text-sm text-fg-muted hover:bg-raised">×</button>
                </>
              )}
              {undoBackupSha && (
                <button
                  type="button"
                  onClick={() => { setGitActionMessage(''); setConfirmUndo(true); }}
                  disabled={activeGitActionKey !== null}
                  className="rounded-md border border-ok-bg px-1.5 py-0.5 text-[11px] text-ok transition-colors hover:border-ok hover:bg-ok-bg disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {t.workspaceGitUndoRollback}
                </button>
              )}
            </div>
          )}
          <GitTabs
            lang={lang}
            changes={
              changedCount === 0 ? (
                <div className="text-xs text-fg-muted">{t.workspaceGitNoChanges}</div>
              ) : (
                <div className="space-y-2">
                  <GitCommitForm
                    lang={lang} selection={selection} message={commitMessage} onChange={setCommitMessage}
                    activeAction={activeGitActionKey} isLoading={isLoading} onCommit={() => void commitGitChanges()}
                  />
                  <GitChangedFiles
                    files={visibleChangedFiles} selectedPaths={selection.selectedPaths}
                    selectedPath={selectedPath} lang={lang} onSelectPath={onSelectPath}
                    onSelectGitFile={onSelectGitFile} busy={activeGitActionKey !== null}
                    onDiscard={discardFile} onToggle={selection.toggle}
                    summaries={summaries} expandedGitDiffKey={expandedGitDiffKey} toggleGitFileDiff={toggleGitFileDiff}
                    gitCopyState={gitCopyState} setGitCopyState={setGitCopyState}
                  />
                  {hiddenChangedCount > 0 && (
                    <button
                      type="button"
                      onClick={selection.loadMore}
                      className="w-full rounded-md border border-line py-1 text-[10px] text-fg-muted transition-colors hover:border-line-strong hover:text-fg"
                    >
                      {t.workspaceGitLoadMore} ({hiddenChangedCount})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDiscardConfirm({ kind: 'all' })}
                    disabled={activeGitActionKey !== null || !selection.canDiscard}
                    title={t.workspaceGitRestoreHint}
                    className="w-full rounded-md border border-line px-2 py-1 text-[10px] text-danger transition-colors hover:border-danger hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t.workspaceGitRestoreAction}
                  </button>
                </div>
              )
            }
            history={
              <div className="space-y-2">
                <h3 className="sr-only">{t.workspaceGitHistoryTitle}</h3>
                <GitHistoryList
                  workspacePath={workspacePath} lang={lang} historyEntries={historyEntries}
                  isLoading={historyLoading} error={historyError} setRetry={setRetry}
                  historyLimit={historyLimit} setHistoryLimit={setHistoryLimit}
                  selectedHistoryHash={selectedHistoryHash} onSelect={setSelectedHistoryHash}
                  busy={activeGitActionKey !== null || historyLoading} onRestore={setRestoreTarget}
                  onOpenCommitReview={onOpenCommitReview}
                />
              </div>
            }
            branch={
              <div className="space-y-2">
                <div className="text-[11px] font-semibold text-fg-soft">{t.workspaceGitBranchLabel}</div>
                {branchError && <GitReadError message={branchError} lang={lang} retry={refreshGit} />}
                {gitBranches.length > 0 && (
                  <label className="block space-y-1">
                    <span className="text-[10px] text-fg-muted">{t.workspaceGitBranchCurrent}</span>
                    <select
                      value={gitBranches.find((branch) => branch.isCurrent)?.name ?? gitStatus.branch ?? ''}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        if (next) void checkoutGitBranch(next);
                      }}
                      disabled={activeGitActionKey !== null}
                      aria-label={t.workspaceGitBranchCurrent}
                      className="w-full rounded-lg border border-line bg-base px-3 py-2 text-xs text-fg outline-none transition-colors focus:border-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {!gitBranches.some(branch => branch.isCurrent || branch.name === gitStatus.branch) && (
                        <option value={gitStatus.branch ?? ''} disabled>{gitStatus.branch || 'HEAD'}</option>
                      )}
                      {gitBranches.map((branch) => (
                        <option key={branch.name} value={branch.name}>
                          {branch.name}
                          {branch.isCurrent ? ' *' : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {selectedHistoryEntry && (
                  <div className="text-[10px] text-fg-muted">
                    {t.workspaceGitHistorySelected}: {selectedHistoryEntry.shortHash}
                  </div>
                )}
                <div className="grid gap-1.5">
                  <input
                    type="text"
                    value={branchName}
                    onChange={(event) => setBranchName(event.currentTarget.value)}
                    placeholder={t.workspaceGitBranchPlaceholder}
                    aria-label={t.workspaceGitCreateBranch}
                    className="w-full min-w-0 rounded-lg border border-line bg-base px-3 py-2 text-xs text-fg outline-none transition-colors placeholder:text-fg-muted focus:border-accent-soft"
                  />
                  <button
                    type="button"
                    onClick={() => void checkoutGitBranch()}
                    disabled={activeGitActionKey !== null || historyLoading || !branchName.trim()}
                    className="rounded-md border border-accent-soft px-3 py-1.5 text-[11px] text-accent-text transition-colors hover:border-accent hover:bg-accent-soft disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {activeGitActionKey === 'branch-checkout' ? t.workspaceGitBranchRunning : t.workspaceGitBranchAction}
                  </button>
                </div>
                <div className="text-[10px] leading-relaxed text-fg-muted">{t.workspaceGitBranchHint}</div>
              </div>
            }
          />
        </>
      )}

      {confirmUndo && undoBackupSha && (
        <RestorePreviewDialog
          workspacePath={workspacePath} targetSha={undoBackupSha} lang={lang ?? 'zh-CN'}
          title={t.workspaceGitUndoRollback} confirm={restoreText(lang ?? 'zh-CN')('Confirm undo', '确认撤销', '確認撤銷')}
          request={(state) => undoGitRecovery(workspacePath, undoBackupSha, state)}
          onSuccess={() => {
            setConfirmUndo(false);
            setUndoBackupSha(null);
            queueGitRefresh(t.workspaceGitUndoRollbackDone);
            useAgentStore.getState().noteWorkspaceMutation();
          }}
          onFailure={(error) => {
            setConfirmUndo(false);
            setGitActionMessage(error || t.workspaceGitActionFailed);
          }}
          onCancel={() => setConfirmUndo(false)}
        >
          <p className="font-mono text-xs text-fg-muted">{undoBackupSha.slice(0, 12)}</p>
        </RestorePreviewDialog>
      )}
      {restoreTarget && (
        <RestoreConfirmDialog
          workspacePath={workspacePath}
          targetSha={restoreTarget.hash}
          targetLabel={restoreTarget.subject}
          lang={lang ?? 'zh-CN'}
          onConfirm={handleRestoreConfirmed}
          onCancel={() => setRestoreTarget(null)}
        />
      )}
      {discardConfirm && (
        <GitDiscardConfirmDialog
          workspacePath={workspacePath} lang={lang ?? 'zh-CN'}
          file={discardConfirm.kind === 'file' ? discardConfirm.file : null}
          onConfirm={applyDiscardResult}
          onCancel={() => setDiscardConfirm(null)}
        />
      )}
    </section>
  );
}
