import { waitForTask } from '../utils/taskScheduling';

export function lspBatchDeadline(timeoutMs: number, cancel?: AbortSignal | (() => boolean)) {
  const end = Date.now() + Math.max(1, timeoutMs);
  const signal = typeof cancel === 'function' ? undefined : cancel;
  const cancelled = typeof cancel === 'function' ? cancel : () => signal?.aborted;
  const stopped = () => Date.now() >= end || !!cancelled();

  async function run<T>(request: () => Promise<T>): Promise<T> {
    if (stopped()) throw new Error('LSP batch cancelled');
    return waitForTask(request, signal, Math.max(1, end - Date.now()));
  }
  return { stopped, run };
}
