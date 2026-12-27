import { invoke } from '@tauri-apps/api/core';
import type { StopBackgroundProcessResult } from '../tools/workspaceToolHelpers';
import { getTranslation, type Lang } from './i18n';

/** 宿主可能成功处理了请求但未停止进程，只有已退出的进程可视为成功。 */
export async function stopManagedProcess(
  pid: number,
  source: string,
  lang?: Lang,
  expected?: { workspacePath: string; startedAt?: number },
): Promise<boolean> {
  const result = await invoke<StopBackgroundProcessResult>('stop_background_process', { pid, source, ...expected });
  if (result?.stopped !== true && !(result?.stopped === false && result.reason === 'not-found')) {
    throw new Error(getTranslation(lang).backgroundProcessStopFailed.replace('{pid}', String(pid)));
  }
  return result.stopped;
}
