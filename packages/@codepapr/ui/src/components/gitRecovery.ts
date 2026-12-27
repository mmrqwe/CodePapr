import { useAgentStore } from '../store/agentStore';
import { interruptedBackup, restorePreviewedBackup } from '../utils/restoreBackup';
import type { RestoreResult, GitOperationResult } from '../utils/snapshot';

/** A dialog can unmount while the host is finishing. Register the backup
 *  before the component handles the result, only in the originating project. */
export async function withGitRecovery<T extends RestoreResult | GitOperationResult | void>(
  workspacePath: string, request: (current: () => boolean) => Promise<T>,
): Promise<T> {
  const origin = useAgentStore.getState()._saveBaseline;
  const current = () => {
    const state = useAgentStore.getState();
    return state._saveBaseline === origin && state.workspacePath === workspacePath;
  };
  const record = (error: unknown) => {
    const backup = interruptedBackup(error);
    if (backup && current()) useAgentStore.getState().rememberFileRecovery(workspacePath, backup.sha);
  };
  try {
    const result = await request(current);
    if (result && !result.ok) record('message' in result ? result.message : result.error);
    return result;
  } catch (error) {
    record(error);
    throw error;
  }
}

export function undoGitRecovery(workspacePath: string, backupSha: string, preview?: string) {
  return withGitRecovery(workspacePath, (current) =>
    restorePreviewedBackup(workspacePath, backupSha, preview, current));
}
