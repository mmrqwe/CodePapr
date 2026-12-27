import type { WorkspaceHostReadTextFileResult } from '@codepapr/core';
import { createId } from '../utils/createId';
import { writeCheckedTextFile } from './workspaceFileChecks';
import type { WriteTextFileResult } from './workspaceToolHelpers';

/** 截断的前缀不能证明完整文件已写入。 */
export function assertWriteVerified(verified: WorkspaceHostReadTextFileResult, expected: string, relativePath: string): void {
  if (verified.truncatedByBytes || verified.truncatedByRange || verified.locationLine != null ||
      verified.content !== expected) {
    throw new Error(
      `文件写入验证失败：${relativePath} 写入后内容与预期不一致。可能由云同步锁或文件系统问题导致，请重试。`
    );
  }
}

/** 每份备份独占一个目录。原路径只写入元数据，不拼接进文件名。 */
async function dumpRollbackBackup(workspacePath: string, path: string, before: string): Promise<string | null> {
  try {
    const directory = `.CodePapr/tool-output/rollback-failed-${createId()}`;
    const relativePath = `${directory}/backup`;
    await writeCheckedTextFile(workspacePath, relativePath, before, null);
    // 元数据失败时仍须在错误中给出原文件和可恢复内容的对应关系。
    await writeCheckedTextFile(workspacePath, `${directory}/source.txt`, path, null).catch(() => undefined);
    return relativePath;
  } catch {
    return null;
  }
}

interface PlannedWrite {
  path: string;
  before: string;
  after: string;
}

interface BatchOptions {
  workspacePath: string;
  label: string;
  signal?: AbortSignal;
  readCurrent: (path: string) => Promise<WorkspaceHostReadTextFileResult>;
  notifyWorkspaceMutation?: (paths: string[]) => void;
}

/** Publish only preflighted edits. A failed verify still counts as a write to undo. */
export async function writeWorkspaceBatch(entries: PlannedWrite[], options: BatchOptions) {
  const { workspacePath, readCurrent, signal, label } = options;
  const applied: Array<PlannedWrite & { result: WriteTextFileResult }> = [];
  for (const [index, entry] of entries.entries()) {
    const { path, before, after } = entry;
    try {
      signal?.throwIfAborted();
      if ((await readCurrent(path)).content !== before) {
        throw new Error(`文件 ${path} 已修改，请重新读取后重试。`);
      }
      signal?.throwIfAborted();
      const result = await writeCheckedTextFile(workspacePath, path, after, before);
      applied.push({ ...entry, result });
      assertWriteVerified(await readCurrent(path), after, path);
      signal?.throwIfAborted();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const failure = `${label} 第 ${index + 1}/${entries.length} 个文件 (${path}) 写入失败: ${reason}`;
      return rollback(applied, options, failure);
    }
  }
  return applied;
}

// Recovery runs even if the user has cancelled the request. Recheck every file
// before rollback so an editor's newer changes survive a failed batch.
async function rollback(
  applied: Array<PlannedWrite & { result: WriteTextFileResult }>,
  { workspacePath, readCurrent, notifyWorkspaceMutation }: BatchOptions,
  failure: string,
): Promise<never> {
  let rolledBack = 0;
  const rollbackFailures: string[] = [];
  const unrestored: string[] = [];
  for (const entry of applied.reverse()) {
    try {
      const current = await readCurrent(entry.path);
      if (current.content !== entry.after && current.content !== entry.before) {
        throw new Error('文件已被其它操作修改，保留最新内容');
      }
      await writeCheckedTextFile(workspacePath, entry.path, entry.before, current.content);
      assertWriteVerified(await readCurrent(entry.path), entry.before, entry.path);
      rolledBack += 1;
    } catch (rollbackErr) {
      unrestored.push(entry.result.path);
      const backup = await dumpRollbackBackup(workspacePath, entry.path, entry.before);
      const reason = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      rollbackFailures.push(
        `${entry.path} 回滚失败: ${reason}${backup ? `（旧内容已备份到 ${backup}）` : ''}`
      );
    }
  }
  let message = failure;
  if (rolledBack > 0) {
    message += `；已自动回滚前 ${rolledBack} 个文件`;
  }
  if (rollbackFailures.length > 0) {
    notifyWorkspaceMutation?.(unrestored);
    message += `；${rollbackFailures.length} 个文件回滚失败：${rollbackFailures.join('；')}。请手动恢复或从对话检查点回滚`;
  }
  throw new Error(message);
}
