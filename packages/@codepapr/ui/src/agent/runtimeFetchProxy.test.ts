import { expect, it, vi } from 'vitest';
import type { AgentWorkerToMainMessage } from './agentWorkerProtocol';
import { RuntimeFetchProxy } from './runtimeFetchProxy';

function createFixture() {
  const messages: AgentWorkerToMainMessage[] = [];
  const proxy = new RuntimeFetchProxy(message => {
    messages.push(message);
    if (message.type !== 'fetch-request') return;
    proxy.accept({ type: 'fetch-response-start', fetchId: message.fetchId, status: 200, statusText: 'OK', headers: [] });
    proxy.accept({ type: 'fetch-response-end', fetchId: message.fetchId });
  }, message => messages.push(message));
  return { fetch: proxy.fetch, messages };
}

it.each(['finish', 'error', 'abort'])('releases a streamed upload on %s before starting any unexpected IPC', async outcome => {
  const { fetch, messages } = createFixture();
  const abort = new AbortController();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  // A slow underlying source must not keep the caller waiting on cancellation.
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; }, cancel });
  const result = fetch('https://test.invalid/', { method: 'POST', body, signal: abort.signal });
  expect(body.locked).toBe(true);
  if (outcome !== 'abort') controller.enqueue(new Uint8Array([1]));
  if (outcome === 'abort') {
    abort.abort();
    await expect(result).rejects.toHaveProperty('name', 'AbortError');
    expect(cancel).toHaveBeenCalledOnce();
    expect(messages).toEqual([]);
  } else if (outcome === 'error') {
    controller.error(new Error('read failed'));
    await expect(result).rejects.toThrow('read failed');
    expect(messages).toEqual([]);
  } else {
    controller.enqueue(new Uint8Array([2, 3]));
    controller.close();
    await expect(result).resolves.toHaveProperty('status', 200);
    expect(messages).toEqual([expect.objectContaining({ type: 'fetch-request', body: new Uint8Array([1, 2, 3]) })]);
    expect(cancel).not.toHaveBeenCalled();
  }
  expect(body.locked).toBe(false);
});

it('merges request headers once and preserves explicit body overrides', async () => {
  const { fetch, messages } = createFixture();
  const request = new Request('https://test.invalid/path', {
    method: 'POST', body: 'one', headers: { 'x-test': 'old', 'x-keep': 'retained' },
  });
  await fetch(request, { headers: { 'X-Test': 'new' }, body: 'override' });
  expect(request.bodyUsed).toBe(false);
  await fetch(request);
  const frames = messages.filter(m => m.type === 'fetch-request');
  expect(frames).toHaveLength(2);
  expect(frames[0].headers).toEqual(expect.arrayContaining([['x-test', 'new'], ['x-keep', 'retained']]));
  expect(frames[1].headers).toEqual(expect.arrayContaining([['x-test', 'old'], ['x-keep', 'retained']]));
  expect(frames.map(m => new TextDecoder().decode(m.body!))).toEqual(['override', 'one']);
  expect(frames.map(m => m.method)).toEqual(['POST', 'POST']);
  expect(request.body?.locked).toBe(false);
});

it('routes interleaved requests independently and releases the body on a late error', async () => {
  const requests: string[] = [];
  const cancel = vi.fn();
  const runtime = new RuntimeFetchProxy(message => {
    if (message.type === 'fetch-request') requests.push(message.fetchId);
  }, cancel);
  const owner = new AbortController();
  const a = runtime.fetch('https://test.invalid/a', { signal: owner.signal });
  const b = runtime.fetch('https://test.invalid/b', { signal: owner.signal });
  const [first, second] = requests;
  expect(first).not.toBe(second);
  for (const fetchId of [second, first]) {
    runtime.accept({ type: 'fetch-response-start', fetchId, status: 200, statusText: 'OK', headers: [] });
    runtime.accept({ type: 'fetch-response-chunk', fetchId, chunk: new TextEncoder().encode(fetchId) });
  }
  runtime.accept({ type: 'fetch-response-error', fetchId: first, error: 'body failed' });
  runtime.accept({ type: 'fetch-response-end', fetchId: second });
  runtime.accept({ type: 'fetch-response-error', fetchId: second, error: 'ignored' });
  owner.abort();
  await expect((await a).text()).rejects.toThrow('body failed');
  await expect((await b).text()).resolves.toBe(second);
  expect(cancel).not.toHaveBeenCalled();
});

it('isolates invalid response metadata and preserves legacy empty and no-content frames', async () => {
  const requests: string[] = [];
  const proxy = new RuntimeFetchProxy(message => {
    if (message.type === 'fetch-request') requests.push(message.fetchId);
  }, vi.fn());
  const invalid = proxy.fetch('https://test.invalid/invalid');
  const empty = proxy.fetch('https://test.invalid/empty');
  const noContent = proxy.fetch('https://test.invalid/no-content');
  proxy.accept({ type: 'fetch-response-start', fetchId: requests[0], status: 0, statusText: '', headers: [] });
  proxy.accept({ type: 'fetch-response-end', fetchId: requests[1] });
  proxy.accept({ type: 'fetch-response-start', fetchId: requests[2], status: 204, statusText: '', headers: [] });
  proxy.accept({ type: 'fetch-response-end', fetchId: requests[2] });
  await expect(invalid).rejects.toThrow();
  await expect(empty).resolves.toMatchObject({ status: 200, body: null });
  await expect(noContent).resolves.toMatchObject({ status: 204, body: null });
});
