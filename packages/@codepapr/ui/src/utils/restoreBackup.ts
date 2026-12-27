import { restoreExecute, restoreUndo } from './snapshot';

function rpcMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^RPC error \[-?\d+\]: /, '');
}

export function isSnapshotBusy(error: unknown) {
  return /^SNAPSHOT_BUSY(?:\s*:|$)/.test(rpcMessage(error));
}

/** Only a host-issued interruption can create a recovery entry. A filename
 *  or a nested error mentioning a code must never authorize a second write. */
export function interruptedBackup(error: unknown) {
  const match = /^SNAPSHOT_RESTORE_PARTIAL:\s*([a-f0-9]{40}):\s*([\s\S]*)$/i.exec(rpcMessage(error));
  if (match) return { sha: match[1], detail: match[2] };
  return undefined;
}

export async function restorePreviewedBackup(
  workspacePath: string, sha: string, workspaceState: string | undefined, current: () => boolean,
) {
  if (!workspaceState?.trim() || !sha) throw new Error('SNAPSHOT_WORKSPACE_CHANGED');
  try {
    await restoreUndo(workspacePath, sha, workspaceState);
  } catch (error) {
    // Only a stale shared reference can be retried using the exact backup
    // and the original preview. A lost response must never issue two writes.
    if (!/^SNAPSHOT_BACKUP_CHANGED(?:\s*:|$)/.test(rpcMessage(error)) || !current()) throw error;
    const result = await restoreExecute(workspacePath, sha, workspaceState);
    if (!result.ok) throw new Error(result.error ?? 'restore failed');
  }
}
