import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '@codepapr/api';
import { AgentIdleTimeoutError, ChatIdleWatchdog } from './chatIdleWatchdog';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const idleMs = 10_000;

function start() {
  let waiting = false;
  const idle = new ChatIdleWatchdog(idleMs, () => waiting);
  const abort = vi.fn();
  const turn = deferred<void>();
  const result = idle.run(() => turn.promise, abort).catch((error: unknown) => error);
  const permission = (active: boolean) => {
    waiting = active;
    idle.rearm();
  };
  return { idle, abort, result, finish: () => turn.resolve(), permission };
}

describe('chatIdleWatchdog', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('releases the timer after success, even when a late event arrives', async () => {
    const { idle, result, finish, abort } = start();
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    idle.observe({ type: 'content-delta', delta: 'ok' });
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    finish();
    await result;
    idle.observe({ type: 'reasoning-delta', delta: 'late' });
    expect(vi.getTimerCount()).toBe(0);
    expect(abort).not.toHaveBeenCalled();
  });

  it('does not count repeated wait notices as model output', async () => {
    const { idle, result, abort } = start();
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    idle.observe({ type: 'stream-wait', waitMs: idleMs - 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ name: 'AgentIdleTimeoutError', idleTimeoutMs: idleMs });
    expect(abort).toHaveBeenCalledOnce();
  });

  it('cancels a stuck task immediately even when permission timers are paused', async () => {
    const controller = new AbortController();
    const abort = vi.fn();
    const idle = new ChatIdleWatchdog(idleMs, () => true);
    const result = idle.run(() => new Promise<never>(() => {}), abort, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(abort).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('protects a slow connection, but aborts a fetch which never settles', async () => {
    const { idle, abort, result } = start();
    const never = deferred<Response>();
    const fetch = idle.wrapFetch(() => never.promise);
    const pending = fetch('https://fixture.invalid');
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
    expect(abort).toHaveBeenCalledOnce();
    never.resolve(new Response('late'));
    await (await pending).text();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resets on tool argument bytes, but aborts a stalled body', async () => {
    const { idle, abort, result } = start();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
    const response = await idle.wrapFetch(async () => new Response(body))('https://fixture.invalid');
    const reader = response.body!.getReader();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(idleMs - 1);
      source.enqueue(new Uint8Array([i]));
      expect((await reader.read()).value?.[0]).toBe(i);
    }
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(idleMs * 2);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
    expect(abort).toHaveBeenCalledOnce();
    await reader.cancel();
    expect(body.locked).toBe(false);
  });

  it('does not mask an HTTP error body stall or pulse on its bytes', async () => {
    const { idle, abort, result } = start();
    const body = new ReadableStream<Uint8Array>();
    const fetch = idle.wrapFetch(async () => new Response(body, { status: 502 }));
    const response = await fetch('https://fixture.invalid');
    expect(response.body).toBe(body);
    await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS + idleMs);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
    expect(abort).toHaveBeenCalledOnce();
    await response.body?.cancel();
  });

  it('releases a consumed response and does not rearm a paused UI operation', async () => {
    const { idle, abort, result } = start();
    const operation = deferred<void>();
    const paused = idle.waitFor(() => operation.promise);
    const original = new Response(': ping\n\ndata: {}\n\n');
    const fetch = idle.wrapFetch(async () => original);
    expect(await (await fetch('https://fixture.invalid')).text()).toContain(': ping');
    expect(original.body?.locked).toBe(false);
    await vi.advanceTimersByTimeAsync(idleMs * 3);
    expect(abort).not.toHaveBeenCalled();
    operation.resolve();
    await paused;
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
  });

  it('rearms after permission resumes and every parallel operation ends', async () => {
    const { idle, abort, permission, result } = start();
    const one = deferred<void>();
    const two = deferred<void>();
    const a = idle.waitFor(() => one.promise);
    const b = idle.waitFor(() => two.promise);
    one.resolve();
    await a;
    await vi.advanceTimersByTimeAsync(idleMs * 3);
    permission(true);
    two.resolve();
    await b;
    await vi.advanceTimersByTimeAsync(idleMs * 3);
    expect(abort).not.toHaveBeenCalled();
    permission(false);
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
  });

  it('preserves retry allowance across a permission dialog, then expires if no retry starts', async () => {
    const { idle, result, abort, permission } = start();
    idle.observe({ type: 'stream-restart', attempt: 3 });
    permission(true);
    await vi.advanceTimersByTimeAsync(100_000);
    permission(false);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(idleMs);
    expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
  });

  it.each([[20_000, 20_000], [Number.NaN, 1000], [Infinity, 1000], [90_000, 1000], [-10, 1000]])(
    'respects bounded request retry delays (%s) and still expires a stalled retry',
    async (delayMs, expected) => {
      const { idle, result, abort } = start();
      idle.observe({ type: 'request-retry', attempt: 1, delayMs });
      await vi.advanceTimersByTimeAsync(expected + idleMs - 1);
      expect(abort).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toBeInstanceOf(AgentIdleTimeoutError);
      expect(abort).toHaveBeenCalledOnce();
    },
  );

  it('ignores late tools and response bytes of a previous turn', async () => {
    const previous = start();
    const tool = deferred<void>();
    const done = previous.idle.waitFor(() => tool.promise);
    const late = deferred<Response>();
    const stale = previous.idle.wrapFetch(() => late.promise)('https://fixture.invalid');
    previous.finish();
    await previous.result;
    const current = start();
    await vi.advanceTimersByTimeAsync(idleMs - 1);
    tool.resolve();
    late.resolve(new Response('late'));
    await done;
    await (await stale).text();
    await vi.advanceTimersByTimeAsync(1);
    expect(await current.result).toBeInstanceOf(AgentIdleTimeoutError);
    expect(previous.abort).not.toHaveBeenCalled();
  });

  it('names the last-resort error so the UI can localize it', () => {
    const error = new AgentIdleTimeoutError(300_000);
    expect(error.name).toBe('AgentIdleTimeoutError');
    expect(error.message).not.toMatch(/Agent idle timeout/i);
  });
});
