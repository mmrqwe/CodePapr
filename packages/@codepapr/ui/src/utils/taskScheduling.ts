export async function yieldToMainThread(maxFrameWaitMs = 24): Promise<void> {
  await new Promise<void>((resolve) => {
    if (
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function' ||
      globalThis.document?.visibilityState === 'hidden'
    ) {
      globalThis.setTimeout(resolve, 0);
      return;
    }

    // Minimized or occluded WebViews may suspend frames without updating visibility.
    // A paint opportunity is useful, but it must never gate the next operation.
    const fallback = globalThis.setTimeout(() => {
      window.cancelAnimationFrame?.(frame);
      resolve();
    }, maxFrameWaitMs);
    const frame = window.requestAnimationFrame(() => {
      clearTimeout(fallback);
      resolve();
    });
  });
}

// Tauri cannot cancel most IPC already sent. Stop waiting as soon as the
// caller leaves, but keep the late response observed, including rejections.
export async function waitForTask<T>(start: () => Promise<T>, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  signal?.throwIfAborted();
  if (!signal && timeoutMs == null) return start();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    const stop = new Promise<never>((_, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (timeoutMs != null) timer = setTimeout(() => reject(new Error('Request timed out')), timeoutMs);
    });
    return await Promise.race([start(), stop]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}
