import {
  DEFAULT_REQUEST_TIMEOUT_MS, MAX_REQUEST_RETRY_DELAY_MS, defaultRequestRetryDelayMs, defaultStreamRetryDelayMs,
} from '@codepapr/api';
import { EMPTY_COMPLETION_RETRY_DELAYS_MS } from '@codepapr/core';
import type { IChatStreamEvent } from '@codepapr/types';

export class AgentIdleTimeoutError extends Error {
  readonly idleTimeoutMs: number;

  constructor(idleTimeoutMs = 300_000) {
    super('The model did not respond; this turn was stopped.');
    this.name = 'AgentIdleTimeoutError';
    this.idleTimeoutMs = idleTimeoutMs;
  }
}

// The stream reader installs its deadline immediately after receiving a chunk.
// Give that timer precedence over the last-resort guard, even for empty SSE.
const STREAM_GRACE_MS = 1_000;

function retryDelay(event: IChatStreamEvent) {
  if (event.type === 'request-retry') {
    const delay = event.delayMs;
    return typeof delay === 'number' && delay >= 0 && delay <= MAX_REQUEST_RETRY_DELAY_MS
      ? delay : defaultRequestRetryDelayMs(event.attempt);
  }
  if (event.type === 'stream-restart') return defaultStreamRetryDelayMs(event.attempt);
  if (event.type === 'round-retry' && event.reason === 'empty') {
    const delays = EMPTY_COMPLETION_RETRY_DELAYS_MS;
    return delays[Math.min(event.attempt, delays.length) - 1] ?? 0;
  }
  return 0;
}

/** Each turn owns its clock. An HTTP request, retry, or pending body gets
 * a bounded allowance. A stalled provider must still have an exit path. */
export class ChatIdleWatchdog {
  private timer?: ReturnType<typeof setTimeout>;
  private expire?: () => void;
  private pauses = 0;
  private allowance = 0;

  constructor(
    private readonly timeoutMs: number,
    private readonly waitingForPermission: () => boolean,
  ) {}

  private clear() {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  readonly rearm = () => {
    this.clear();
    if (!this.expire || this.pauses || this.waitingForPermission()) return;
    this.timer = setTimeout(() => this.expire?.(), this.timeoutMs + this.allowance);
  };

  private arm(allowance: number) {
    this.allowance = allowance;
    this.rearm();
  }

  observe(event: IChatStreamEvent) {
    // Status notifications alone cannot keep a dead stream alive.
    if (event.type === 'stream-wait') return;
    const delta = event.type === 'content-delta' || event.type === 'reasoning-delta';
    this.arm(delta ? STREAM_GRACE_MS : retryDelay(event));
  }

  async run<T>(task: () => Promise<T>, abort: () => void, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let cancel!: () => void;
    const timeout = new Promise<never>((_, reject) => {
      // An unresponsive transport can also ignore abort. Settle this owner now,
      // including while permission waits have suspended the normal timer.
      cancel = () => reject(new DOMException('Session was cancelled', 'AbortError'));
      this.expire = () => {
        // Preserve the watchdog error even if the abort also rejects the fetch.
        reject(new AgentIdleTimeoutError(this.timeoutMs));
        abort();
      };
    });
    signal?.addEventListener('abort', cancel, { once: true });
    this.arm(0);
    try {
      return await Promise.race([timeout, task()]);
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.expire = undefined;
      this.clear();
    }
  }

  /** Parallel tools each hold a pause until the last one finishes. */
  async waitFor<T>(operation: () => Promise<T>): Promise<T> {
    this.pauses++;
    this.clear();
    try {
      return await operation();
    } finally {
      this.pauses--;
      this.arm(0);
    }
  }

  wrapFetch(baseFetch: typeof globalThis.fetch): typeof globalThis.fetch {
    return async (input, init) => {
      // The HTTP deadline also protects error-body reads.
      this.arm(DEFAULT_REQUEST_TIMEOUT_MS);
      const response = await baseFetch(input, init);
      if (!response.ok || !response.body) return response;
      const reader = response.body.getReader();
      const pulse = () => this.arm(STREAM_GRACE_MS);
      pulse();
      // Tool argument chunks can make progress before any parsed UI event.
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              reader.releaseLock();
              controller.close();
              return;
            }
            if (value?.byteLength) pulse();
            controller.enqueue(value);
          } catch (error) {
            reader.releaseLock();
            controller.error(error);
          }
        },
        cancel(reason) {
          const pending = reader.cancel(reason);
          reader.releaseLock();
          return pending;
        },
      });
      return new Response(body, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      });
    };
  }
}
