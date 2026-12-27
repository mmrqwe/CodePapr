/** Some desktop transports accept an AbortSignal but only inspect it before
 * starting a request. Bound the caller's wait and discard a late response. */
export class UnconfirmedAbort extends Error {
  constructor() {
    super('Transport did not acknowledge cancellation');
    this.name = 'AbortError';
  }
}

function untilAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel!: () => void;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    // Give fetch's own abort rejection this event loop turn. A request still
    // pending afterwards may be running on the server and must not be replayed.
    cancel = () => { fallback = setTimeout(() => reject(new UnconfirmedAbort()), 0); };
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
  return Promise.race([pending, stopped]).finally(() => {
    if (fallback !== undefined) clearTimeout(fallback);
    signal.removeEventListener('abort', cancel);
  });
}

export function connect(
  fetchFn: typeof globalThis.fetch, url: string, options: RequestInit, signal: AbortSignal,
): Promise<Response> {
  const pending = Promise.resolve(fetchFn(url, { ...options, signal })).then(response => {
    if (signal.aborted) {
      void response.body?.cancel().catch(() => undefined);
      throw new UnconfirmedAbort();
    }
    return response;
  });
  return untilAbort(pending, signal);
}

/** Own the reader so a timeout can cancel and unlock a stalled body. Native
 * response.text()/json() hold a private reader until the transport settles. */
async function readText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body?.getReader) return untilAbort(response.text(), signal);
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (signal.aborted) throw new UnconfirmedAbort();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

/** A disconnected error body must not discard an HTTP rejection or a cooldown.
 * Do not copy the transport exception into the user-facing response. */
export async function readErrorBody(response: Response, signal: AbortSignal) {
  try {
    const body = await readText(response, signal);
    if (signal.aborted) throw new UnconfirmedAbort();
    return { body, timedOut: false, unconfirmed: false };
  } catch (error) {
    return {
      body: '',
      timedOut: signal.aborted,
      unconfirmed: error instanceof UnconfirmedAbort,
    };
  }
}

export async function readJson(response: Response, signal?: AbortSignal): Promise<unknown> {
  if (!signal) return response.json();
  if (!response.body?.getReader) {
    const value: unknown = await untilAbort(response.json(), signal);
    if (signal.aborted) throw new UnconfirmedAbort();
    return value;
  }
  return JSON.parse(await readText(response, signal)) as unknown;
}

/** Wait only before an automatic stream replay. Ordinary completion and user
 * cancellation never depend on a transport's potentially stalled teardown. */
export async function confirmStreamCancellation(cancelled: Promise<boolean>, signal?: AbortSignal) {
  if (signal?.aborted) return false;
  let stop!: () => void;
  const expired = new Promise<false>(resolve => { stop = () => resolve(false); });
  const timer = setTimeout(stop, 250);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    return await Promise.race([cancelled, expired]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/** Accept delay-seconds or a server's HTTP-date. Ignore malformed values,
 * including signed/decimal numbers that Date.parse can interpret as dates. */
export function retryAfterMs(response: Response): number {
  if (response.status !== 429 && response.status !== 503) return 0;
  const hint = response.headers.get('retry-after')?.trim();
  if (!hint) return 0;
  if (/^\d+$/.test(hint)) return Number(hint) * 1_000;
  if (!/^[A-Za-z]{3}, .+ GMT$/i.test(hint)) return 0;
  const date = Date.parse(hint);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}
