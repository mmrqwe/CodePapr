import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudeProvider, DeepSeekProvider, LocalProvider, OpenAIProvider, ResponseProvider,
} from '../src';
import { DEFAULT_REQUEST_MAX_RETRIES } from '../src/providers/ILLMProvider';

const request = { model: 'offline', messages: [] };
const config = { apiKey: 'fixture', requestRetryDelayMs: () => 0, streamRetryDelayMs: () => 0 };
const complete = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
const logEvent = (events: string[]) => ({ type }: { type: string }) => events.push(type);
const providers = [OpenAIProvider, DeepSeekProvider, ClaudeProvider, ResponseProvider, LocalProvider]
  .map(Provider => ({ Provider }));

afterEach(() => { vi.useRealTimers(); });

describe.each(providers)('$Provider.name connection budget', ({ Provider }) => {
  it('stops after the HTTP attempts, without restarting a stream that never opened', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('connection lost'));
    const events: string[] = [];
    const provider = new Provider({ ...config, fetchFn });
    await expect(provider.streamChat(request, logEvent(events))).rejects.toMatchObject({
      attempts: DEFAULT_REQUEST_MAX_RETRIES, retriable: true,
    });
    expect(fetchFn).toHaveBeenCalledTimes(DEFAULT_REQUEST_MAX_RETRIES);
    expect(events).toEqual(Array(DEFAULT_REQUEST_MAX_RETRIES - 1).fill('request-retry'));
  });

  it('honors one-attempt mode for failed HTTP responses', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('offline', { status: 503 }));
    const provider = new Provider({ ...config, fetchFn, maxRetries: 1 });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ status: 503, attempts: 1 });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

it('uses the stream budget for a broken body, then only HTTP attempts for a lost connection', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"half"}}]}\n\n'))
    .mockResolvedValueOnce(new Response('busy', { status: 429 }))
    .mockRejectedValue(new TypeError('offline'));
  const events: string[] = [];
  const provider = new OpenAIProvider({ ...config, fetchFn, maxRetries: 2 });
  await expect(provider.streamChat(request, logEvent(events))).rejects.toMatchObject({ attempts: 2 });
  expect(fetchFn).toHaveBeenCalledTimes(3);
  expect(events).toEqual(['content-delta', 'stream-restart', 'request-retry']);
});

describe('Retry-After', () => {
  const now = Date.UTC(2026, 0, 1);
  const limited = (value: string) => new Response('busy', { status: 429, headers: { 'retry-after': value } });
  const interrupted = (status: number, delay: string) => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('gateway body interrupted')); },
  }), { status, headers: { 'retry-after': delay, 'x-request-id': 'known' } });

  it.each([401, 403, 429, 503])('does not replay HTTP %i on a broken error body despite an explicit cooldown or rejection', async status => {
    const fetchFn = vi.fn<typeof fetch>(async () => interrupted(status, '600'));
    const provider = new OpenAIProvider({ ...config, fetchFn, maxRetries: 2, streamMaxRetries: 1 });
    const onEvent = vi.fn();
    await expect(provider.streamChat(request, onEvent)).rejects.toMatchObject({
      status, requestId: 'known', attempts: 1, retriable: false,
    });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('observes a short cooldown even when the gateway disconnects after the headers', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(interrupted(503, '9')).mockResolvedValueOnce(complete());
    const result = new OpenAIProvider({ ...config, fetchFn }).streamChat(request, vi.fn());
    await vi.advanceTimersByTimeAsync(8_999);
    expect(fetchFn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).choices[0].message.content).toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['12', 12_000], [new Date(now + 15_000).toUTCString(), 15_000],
    ['0', 1_000], ['-123', 1_000], ['bad header', 1_000],
  ] as const)('respects %s and preserves the ordinary minimum backoff', async (header, delay) => {
    vi.useFakeTimers({ now });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(limited(header)).mockResolvedValueOnce(complete());
    const onEvent = vi.fn();
    const provider = new OpenAIProvider({ apiKey: 'fixture', fetchFn });
    const result = provider.streamChat(request, onEvent);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(fetchFn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).choices[0].message.content).toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    if (delay > 1000) expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'request-retry', delayMs: delay }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns rate limiting immediately when the server asks for more than the bounded wait', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => limited('7200'));
    const provider = new OpenAIProvider({ ...config, fetchFn, maxRetries: 2, streamMaxRetries: 1 });
    const events = vi.fn();
    await expect(provider.streamChat(request, events)).rejects.toMatchObject({ status: 429, attempts: 1 });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(events).not.toHaveBeenCalled();
  });

  it('cancels the requested wait without starting another request', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>(async () => limited('30'));
    const provider = new OpenAIProvider({ apiKey: 'fixture', fetchFn });
    const caller = new AbortController();
    const result = provider.streamChat(request, vi.fn(), caller.signal);
    await vi.advanceTimersByTimeAsync(5_000);
    caller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('transports that ignore the signal', () => {
  it('reports the actual attempt count when a 200 body stalls after a retried HTTP failure', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValueOnce(new Response(new ReadableStream()));
    const provider = new OpenAIProvider({ ...config, timeout: 15, fetchFn, maxRetries: 3 });
    const result = provider.chat(request).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toMatchObject({ attempts: 2, maxRetries: 3, retriable: false });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([200, 503])('bounds a stalled HTTP %i body and unlocks it even if cancellation stalls too', async status => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream({ cancel });
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(body, { status }));
    const provider = new OpenAIProvider({ ...config, fetchFn, maxRetries: 3, timeout: 15 });
    const failure = vi.fn();
    void provider.chat(request).catch(failure);
    await vi.advanceTimersByTimeAsync(20);
    expect(failure).toHaveBeenCalledWith(expect.objectContaining({
      name: 'ProviderRequestError', message: expect.stringContaining('timed out'),
    }));
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates simultaneous timeouts and user cancellation, discarding late response bodies', async () => {
    vi.useFakeTimers();
    const replies: ((response: Response) => void)[] = [];
    const provider = new OpenAIProvider({
      ...config, timeout: 15, maxRetries: 3, streamMaxRetries: 2,
      fetchFn: () => new Promise(resolve => { replies.push(resolve); }),
    });
    const failures: unknown[] = [];
    const controllers = Array.from({ length: 12 }, () => new AbortController());
    controllers.forEach((c, i) => {
      void provider.streamChat(request, vi.fn(), c.signal).catch(e => { failures[i] = e; });
    });
    controllers.forEach((c, i) => { if (i % 2 === 0) c.abort(); });
    await vi.advanceTimersByTimeAsync(1);
    expect(failures.filter(Boolean)).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(200);
    expect(replies).toHaveLength(12);
    controllers.forEach((_, i) => expect(failures[i]).toMatchObject(
      i % 2 ? { name: 'ProviderRequestError', attempts: 1, retriable: false } : { name: 'AbortError' },
    ));
    const discard = vi.fn();
    replies.forEach(resolve => resolve(new Response(new ReadableStream({ cancel: discard }))));
    await vi.advanceTimersByTimeAsync(0);
    expect(discard).toHaveBeenCalledTimes(12);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('safely consumes a late rejection without disturbing the next request', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const fetchFn = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce(complete());
    const provider = new OpenAIProvider({ ...config, fetchFn, timeout: 20 });
    const stalled = provider.streamChat(request, vi.fn()).catch(error => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await stalled).toMatchObject({ attempts: 1, retriable: false, message: expect.stringContaining('timed out') });
    const next = provider.streamChat(request, vi.fn());
    reject(new Error('late failure'));
    expect((await next).choices[0].message.content).toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
