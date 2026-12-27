import { invoke } from '@tauri-apps/api/core';
import { buildProjectGraphBootstrapSummary } from './promptBuilders';
import type { Lang } from './types';

/** Only main-thread task agents use this summary. Never retain the full graph. */
export function createProjectGraphSummaryReader(workspacePath: string, lang: Lang, timeoutMs: number) {
  let shared: Promise<string | undefined> | undefined;

  async function read() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        invoke<string | null>('load_projectgraph_cache', { workspacePath }),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
      const graph = raw && JSON.parse(raw)?.projectGraph;
      return graph ? buildProjectGraphBootstrapSummary(graph, undefined, undefined, lang) : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const summary = shared ??= read();
    if (!signal) return summary;
    // Other subagents can still be waiting on this read.
    return new Promise<string | undefined>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      void summary.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  };
}
