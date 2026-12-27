import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../src';

const encode = (payload: unknown) => new TextEncoder().encode('data: ' + JSON.stringify(payload) + '\n\n');
const partial = { choices: [{ delta: { tool_calls: [{
  index: 0, id: 'old', function: { name: 'read', arguments: '{"path":"a' },
}] } }] };
const overload = { error: { type: 'overloaded_error', message: 'busy' } };
const success = { choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] };
const pending = () => new Promise<void>(() => {});

function stalled(payload: unknown, cancel: () => Promise<void>) {
  const body = new ReadableStream({ start(c) { c.enqueue(encode(payload)); }, cancel });
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body))
    .mockResolvedValueOnce(new Response(encode(success)));
  const provider = new OpenAIProvider({
    apiKey: 'test', fetchFn, idleTimeoutMs: 15, streamMaxRetries: 1, streamRetryDelayMs: () => 0,
  });
  const controller = new AbortController();
  const events: string[] = [];
  const result = provider.streamChat({ messages: [], model: 'simulated' }, event => {
    events.push(event.type);
  }, controller.signal);
  return { body, fetchFn, result, events, controller };
}

afterEach(() => vi.useRealTimers());

describe('SSE cancellation before a retry', () => {
  it.each([false, true])('does not replay a partial tool stream when cancellation stalls or rejects (reject=%s)', async reject => {
    vi.useFakeTimers();
    const cancel = vi.fn(reject ? async () => { throw new Error('cleanup failed'); } : pending);
    const { body, fetchFn, result, events } = stalled(partial, cancel);
    const error = result.catch(e => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(await error).toMatchObject({ name: 'StreamIdleTimeoutError', retriable: false });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for an asynchronous cancellation before reconnecting and discards the unfinished call', async () => {
    vi.useFakeTimers();
    const { body, fetchFn, result, events } = stalled(partial, () => new Promise(resolve => setTimeout(resolve, 40)));
    await vi.advanceTimersByTimeAsync(20);
    expect(fetchFn).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(40);
    expect((await result).choices[0].message).toMatchObject({ content: 'recovered', toolCalls: undefined });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(body.locked).toBe(false);
    expect(events).toEqual(['stream-restart', 'content-delta']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the original API error when a gateway leaves the failed connection open', async () => {
    vi.useFakeTimers();
    const { fetchFn, result } = stalled(overload, pending);
    const error = result.catch(e => e);
    await vi.advanceTimersByTimeAsync(500);
    expect(await error).toMatchObject({ name: 'ProviderRequestError', retriable: false, message: expect.stringContaining('busy') });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles user cancellation even during an unresponsive cleanup', async () => {
    vi.useFakeTimers();
    const { body, fetchFn, result, controller } = stalled(partial, pending);
    await vi.advanceTimersByTimeAsync(20);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
