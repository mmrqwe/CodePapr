import { applyEpochCompaction, isSafeCheckpointInsert, type EpochCompactionParams } from './epochCompaction';
import type { StoreGet, StoreSet } from './types';

export type CompactionScope = ReturnType<typeof createCompactionScope>;

/** Keep model and curator calls cancellable until their history is committed. */
export function createCompactionScope(
  set: StoreSet,
  get: StoreGet,
  subscribe: (listener: (state: ReturnType<StoreGet>) => void) => () => void,
) {
  async function watch<T>(
    ownsScope: (state: ReturnType<StoreGet>) => boolean,
    run: (signal: AbortSignal) => Promise<T>,
    additionalSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const check = (state: ReturnType<StoreGet>) => {
      if (!ownsScope(state)) cancel();
    };
    const unsubscribe = subscribe(check);
    additionalSignal?.addEventListener('abort', cancel, { once: true });
    try {
      if (additionalSignal?.aborted) cancel();
      check(get());
      return await run(controller.signal);
    } finally {
      unsubscribe();
      additionalSignal?.removeEventListener('abort', cancel);
    }
  }

  function apply(
    params: EpochCompactionParams,
    ownsScope: (state: ReturnType<StoreGet>) => boolean,
    additionalSignal?: AbortSignal,
  ) {
    return watch(
      (state) => ownsScope(state) && state.workspacePath === params.workspacePath &&
        isSafeCheckpointInsert(params.baseMessages, state.sessionMessages[params.sessionId] ?? [], params.checkpoint.insertIndex),
      (abortSignal) => applyEpochCompaction(get, set, { ...params, abortSignal }),
      additionalSignal,
    );
  }

  return { watch, apply };
}
