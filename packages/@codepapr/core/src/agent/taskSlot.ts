/**
 * task 工具并发槽：同一 JS 领域内最多同时跑 N 个子代理会话。
 * 主线程 uiTaskTool 与 Worker task handler 各自一份模块单例（隔离正确：
 * 两条运行时不会同时执行同一批 task）。
 */

export const TASK_PARALLEL_CONCURRENCY = 4;

export function createTaskSlot(limit: number = TASK_PARALLEL_CONCURRENCY) {
  const max = Math.max(1, limit);
  let active = 0;
  const waiters = new Set<() => void>();

  const withTaskSlot = async <T>(
    fn: () => Promise<T>, signal?: AbortSignal, maxQueueWaitMs = Infinity,
  ): Promise<T> => {
    signal?.throwIfAborted();
    let deadline: number | undefined;
    if (active < max) {
      active += 1;
    } else {
      if (Number.isFinite(maxQueueWaitMs)) deadline = performance.now() + maxQueueWaitMs;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          waiters.delete(acquire);
          reject(signal?.reason);
        };
        const acquire = () => {
          waiters.delete(acquire);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        waiters.add(acquire);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    try {
      // 等待者获分配后，调用方仍可能在下一个微任务前取消。
      signal?.throwIfAborted();
      // The preceding task's timeout can release this slot in a microtask
      // before our own equally due parent timer runs. Never start a stale request.
      if (deadline !== undefined && performance.now() >= deadline) {
        throw new Error(`工具执行超时 (${maxQueueWaitMs / 1000}s)`);
      }
      return await fn();
    } finally {
      const next = waiters.values().next().value;
      if (next) next();
      else active -= 1;
    }
  };

  return {
    withTaskSlot,
    activeCount: () => active,
  };
}

export const withTaskSlot = createTaskSlot().withTaskSlot;
