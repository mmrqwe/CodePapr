import type { IChatStreamEvent } from '@codepapr/types';

type TextDelta = Extract<IChatStreamEvent, { type: 'content-delta' | 'reasoning-delta' }>;
const MAX_BUFFERED_CHARS = 4096;

/** Coalesce adjacent text on one request. Channel changes stay in sequence,
 * and every tool, retry or accounting event follows all preceding text. */
export function createAgentStreamBuffer(emit: (event: IChatStreamEvent) => void, intervalMs: number) {
  let queue: TextDelta[] = [];
  let chars = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function flush() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!chars) return;
    // A listener can synchronously cancel the same run. Detach its batch first.
    const batch = queue;
    queue = [];
    chars = 0;
    for (const event of batch) emit(event);
  }

  function push(event: IChatStreamEvent) {
    if (closed) return;
    if (event.type !== 'content-delta' && event.type !== 'reasoning-delta') {
      flush();
      if (!closed) emit(event);
      return;
    }
    if (!event.delta) return;
    const last = queue.at(-1);
    if (last?.type === event.type) last.delta += event.delta;
    else queue.push({ ...event });
    chars += event.delta.length;
    if (chars >= MAX_BUFFERED_CHARS) flush();
    else timer ??= setTimeout(flush, intervalMs);
  }

  function finish() {
    closed = true;
    flush();
  }

  return { push, finish };
}
