import { invoke } from '@tauri-apps/api/core';
import { enqueueProjectStateSave } from './projectStorage';

export interface EnsureResult {
  ready: boolean;
  createdRepo: boolean;
  /** true 表示检测到既有 shadow repo 损坏，已改名保留损坏目录并重建。 */
  rebuilt?: boolean;
  headSha: string | null;
  error: string | null;
}

export interface SnapshotInfo {
  sha: string;
  shortHash: string;
  label: string;
  timestamp: number;
  fileCount: number;
  isHead: boolean;
}

export interface FileChange {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  lineStatsUnavailable?: boolean;
}

export interface RestorePlan {
  noChanges?: boolean;
  /** Snapshot of the workspace at preview time, checked before overwriting files. */
  workspaceState?: string;
  targetSha: string;
  targetLabel: string;
  targetFileCount: number;
  filesToRestore: FileChange[];
  filesToDelete: string[];
  filesUnchanged: number;
  /** 执行时会被删除的未跟踪文件（不在目标快照中、也不被 gitignore 忽略）。 */
  untrackedToDelete?: string[];
  /** 执行时会被覆盖的未提交改动数（先进备份快照，可撤销找回）。 */
  dirtyOverwritten?: number;
}

export interface RestoreResult {
  noChanges?: boolean;
  ok: boolean;
  filesRestored: number;
  filesDeleted: number;
  backupRef: string | null;
  /** 备份快照的 commit SHA：撤销时校验 BACKUP_REF 未被其它操作覆盖。 */
  backupSha?: string | null;
  error: string | null;
}

export interface FileDiff extends FileChange {
  patch: string | null;
}

export interface GitStatusEntry {
  path: string;
  oldPath: string | null;
  indexStatus: string;
  worktreeStatus: string;
  isUntracked: boolean;
}

export interface GitStatusResult {
  available: boolean;
  isRepo: boolean;
  branch: string | null;
  headShort: string | null;
  entries: GitStatusEntry[];
  message: string | null;
}

export interface GitDiffResult {
  available: boolean;
  stat: string;
  diff: string;
  truncated: boolean;
  files: FileDiff[];
  message: string | null;
}

export interface GitLogEntry {
  sha: string;
  shortHash: string;
  author: string;
  email: string;
  timestamp: number;
  message: string;
  refs: string[];
  isHead: boolean;
}

export interface GitOperationResult {
  ok: boolean;
  action: string;
  message: string;
  backupRef: string | null;
}

export interface GitBranch {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  targetSha: string;
}

export interface CommitChangedFiles {
  sha: string;
  parentSha: string | null;
  files: FileChange[];
  totalAdditions: number;
  totalDeletions: number;
}

export async function snapshotEnsure(workspacePath: string): Promise<EnsureResult> {
  return invoke<EnsureResult>('snapshot_ensure', { workspacePath });
}

export async function snapshotCreate(workspacePath: string, label: string): Promise<SnapshotInfo | null> {
  return invoke<SnapshotInfo | null>('snapshot_create', { workspacePath, label });
}

/** 锁冲突类错误：并发 git 操作互抢 index/ref 锁时的典型报错。 */
const GIT_LOCK_CONTENTION_PATTERN = /lock|locked|busy|another git process/i;

/**
 * 带重试的 checkpoint 快照创建。
 *
 * checkpoint 在每条用户消息的关键路径上创建，与面板刷新/agent git 工具可能
 * 并发。虽然 Rust 侧已按工作区串行化 shadow-git 操作，仍保留锁冲突重试作为
 * 纵深防御（例如外部进程触碰 .CodePapr/git）。仅对锁冲突类错误重试，
 * 其它错误立即抛出（由调用方降级处理）。
 */
export async function snapshotCreateWithRetry(
  workspacePath: string,
  label: string,
  options?: {
    attempts?: number;
    baseDelayMs?: number;
    /** 每次重试前调用；返回 true 时放弃重试并抛出最后一次错误。 */
    shouldAbort?: () => boolean;
  },
): Promise<SnapshotInfo | null> {
  const attempts = Math.max(1, options?.attempts ?? 3);
  const baseDelayMs = options?.baseDelayMs ?? 400;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await snapshotCreate(workspacePath, label);
    } catch (err) {
      lastError = err;
      const message = err instanceof Error ? err.message : String(err);
      const retriable = GIT_LOCK_CONTENTION_PATTERN.test(message);
      if (!retriable || attempt === attempts - 1) {
        break;
      }
      if (options?.shouldAbort?.()) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
      if (options?.shouldAbort?.()) break;
    }
  }
  throw lastError;
}

export async function snapshotList(workspacePath: string, limit?: number): Promise<SnapshotInfo[]> {
  return invoke<SnapshotInfo[]>('snapshot_list', { workspacePath, limit: limit ?? null });
}

export async function snapshotHeadSha(workspacePath: string): Promise<string | null> {
  return invoke<string | null>('snapshot_head_sha', { workspacePath });
}

export async function restorePlan(workspacePath: string, targetSha: string): Promise<RestorePlan> {
  return invoke<RestorePlan>('restore_plan', { workspacePath, targetSha });
}

export async function restoreExecute(workspacePath: string, targetSha: string, expectedWorkspaceState?: string): Promise<RestoreResult> {
  return invoke<RestoreResult>('restore_execute', {
    workspacePath, targetSha, ...(expectedWorkspaceState === undefined ? {} : { expectedWorkspaceState }),
  });
}

export async function restoreUndo(
  workspacePath: string,
  expectedBackupSha?: string | null,
  expectedWorkspaceState?: string,
): Promise<void> {
  return invoke<void>('restore_undo', {
    workspacePath,
    expectedBackupSha: expectedBackupSha ?? null,
    ...(expectedWorkspaceState === undefined ? {} : { expectedWorkspaceState }),
  });
}

export async function snapshotChangedFiles(workspacePath: string, sha: string): Promise<CommitChangedFiles> {
  return invoke<CommitChangedFiles>('snapshot_changed_files', { workspacePath, sha });
}

/** `toSha` 可为提交引用，或特殊值 `WORKTREE`（对比 from 与当前工作区）。 */
export async function diffSnapshots(workspacePath: string, fromSha: string, toSha: string): Promise<FileDiff[]> {
  return invoke<FileDiff[]>('diff_snapshots', { workspacePath, fromSha, toSha });
}

export async function snapshotFileContent(workspacePath: string, sha: string, path: string, maxBytes?: number): Promise<string> {
  return invoke<string>('snapshot_file_content', { workspacePath, sha, path, maxBytes });
}

export async function snapshotIndexFileContent(workspacePath: string, path: string, maxBytes?: number): Promise<string> {
  return invoke<string>('snapshot_index_file_content', { workspacePath, path, maxBytes });
}

export async function gitStatus(workspacePath: string): Promise<GitStatusResult> {
  return invoke<GitStatusResult>('git_status', { workspacePath });
}

export async function gitDiff(
  workspacePath: string, staged?: boolean, pathspecs?: string[], options?: { literalPaths: boolean },
): Promise<GitDiffResult> {
  return invoke<GitDiffResult>('git_diff', {
    workspacePath, staged: staged ?? null, pathspecs: pathspecs ?? null, ...options,
  });
}

export async function gitLog(workspacePath: string, limit?: number): Promise<GitLogEntry[]> {
  return invoke<GitLogEntry[]>('git_log', { workspacePath, limit: limit ?? null });
}

export async function gitStage(workspacePath: string, all?: boolean, pathspecs?: string[]): Promise<GitOperationResult> {
  return invoke<GitOperationResult>('git_stage', { workspacePath, all: all ?? null, pathspecs: pathspecs ?? null });
}

export async function gitCommit(
  workspacePath: string,
  message: string,
  stageAll?: boolean,
  pathspecs?: string[],
  allowEmpty?: boolean,
): Promise<GitOperationResult> {
  return invoke<GitOperationResult>('git_commit', {
    workspacePath, message,
    stageAll: stageAll ?? null,
    pathspecs: pathspecs ?? null,
    allowEmpty: allowEmpty ?? null,
  });
}

export async function gitBranchList(workspacePath: string): Promise<GitBranch[]> {
  return invoke<GitBranch[]>('git_branch_list', { workspacePath });
}

export async function gitBranchCheckout(
  workspacePath: string,
  branchName: string,
  create?: boolean,
  createIfMissing?: boolean,
  startPoint?: string,
): Promise<GitOperationResult> {
  return invoke<GitOperationResult>('git_branch_checkout', {
    workspacePath, branchName,
    create: create ?? null,
    createIfMissing: createIfMissing ?? null,
    startPoint: startPoint ?? null,
  });
}

export interface GitRestoreFilesPlan {
  workspaceState: string;
  filesToRestore: string[];
  filesToDelete: string[];
}

export interface GitDiscardTarget {
  workspacePath: string;
  pathspecs: string[] | null;
  source: string | null;
  includeUntracked: boolean | null;
}

export function gitRestoreFilesPlan(target: GitDiscardTarget): Promise<GitRestoreFilesPlan> {
  return invoke<GitRestoreFilesPlan>('git_restore_files_plan', { ...target });
}

export function gitRestoreFiles(target: GitDiscardTarget, expectedWorkspaceState: string): Promise<GitOperationResult> {
  return invoke<GitOperationResult>('git_restore_files', { ...target, expectedWorkspaceState });
}

// ── Checkpoint Timeline ───────────────────────────────────────────────

export interface CheckpointRecord {
  id: number;
  sessionId: string;
  messageId: string;
  sha: string;
  label: string;
  fileCount: number;
  createdAt: number;
}

export async function saveCheckpointRecord(
  workspacePath: string,
  sessionId: string,
  messageId: string,
  sha: string,
  label: string,
  fileCount: number,
): Promise<void> {
  return enqueueProjectStateSave(workspacePath, () => invoke<void>('save_checkpoint_record', {
    workspacePath, sessionId, messageId, sha, label, fileCount,
  }));
}

export async function loadCheckpointRecords(
  workspacePath: string,
  sessionId?: string,
): Promise<CheckpointRecord[]> {
  return invoke<CheckpointRecord[]>('load_checkpoint_records', {
    workspacePath,
    sessionId: sessionId ?? null,
  });
}

export async function deleteCheckpointByMessage(
  workspacePath: string,
  messageId: string,
): Promise<void> {
  return enqueueProjectStateSave(workspacePath, () =>
    invoke<void>('delete_checkpoint_by_message', { workspacePath, messageId }));
}

export async function deleteCheckpointsForSession(
  workspacePath: string,
  sessionId: string,
): Promise<void> {
  return enqueueProjectStateSave(workspacePath, () =>
    invoke<void>('delete_checkpoints_for_session', { workspacePath, sessionId }));
}
