/** 读完响应体后再取消计时。fetch 收到响应头就会 resolve。 */
export async function marketFetch<T>(
  url: string, accept: string, consume: (response: Response) => Promise<T>, signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Download timed out', 'TimeoutError')), 30_000);
  try {
    const response = await fetch(url, {
      headers: { Accept: accept }, signal: controller.signal, redirect: 'error',
    });
    controller.signal.throwIfAborted();
    const result = await consume(response);
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export async function fetchMarketJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  return marketFetch(url, 'application/json', async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    return response.json() as Promise<T>;
  }, signal);
}
