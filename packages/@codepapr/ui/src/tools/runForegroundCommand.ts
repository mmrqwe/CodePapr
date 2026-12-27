import { invoke } from '@tauri-apps/api/core';
import { createId } from '../utils/createId';

/** Tauri invoke 本身不可中断。用独立请求令牌取消在途命令或文件遍历。 */
export async function runForegroundCommand<T = unknown>(
  command: 'run_workspace_command' | 'run_workspace_shell_command' | 'install_app_npm_deps'
    | 'search_workspace_paths' | 'search_workspace_text',
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const cancelToken = signal ? `cmd_${createId()}` : undefined;
  const cancel = () => {
    void invoke('cancel_running_command', { token: cancelToken }).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await invoke<T>(command, { ...args, cancelToken });
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
