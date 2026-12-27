/** Post-processing is optional. A failed or cancelled step must not lose the
 * result of a tool that already completed. A late rejection remains observed. */
export async function tryOutputStep<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return;
  let onAbort: (() => void) | undefined;
  try {
    if (!signal) return await run();
    const cancelled = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([run(), cancelled]);
  } catch {
    return undefined;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
