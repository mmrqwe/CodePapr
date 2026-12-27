import { describe, expect, it, vi } from 'vitest';
import {
  BaseLLMProvider,
  DEFAULT_REQUEST_MAX_RETRIES,
  defaultRequestRetryDelayMs,
  DEFAULT_REQUEST_RETRY_DELAYS_MS,
  ProviderRequestError,
} from '../src/providers/ILLMProvider';
import type { IChatRequest, IChatResponse } from '@codepapr/types';

/** 暴露受保护的 fetchWithRetry 以便直接测试重试/超时语义。 */
class TestProvider extends BaseLLMProvider {
  name = 'test';
  models = ['test-model'];
  async chat(_request: IChatRequest, _signal?: AbortSignal): Promise<IChatResponse> {
    throw new Error('not used');
  }
  public callFetch(
    url: string,
    options: RequestInit,
    signal?: AbortSignal,
    onRequestRetry?: (attempt: number, maxRetries: number, error: Error) => void
  ) {
    return this.fetchWithRetry(url, options, signal, onRequestRetry);
  }
}

function makeProvider(overrides: {
  fetchFn: typeof fetch;
  timeout?: number;
  maxRetries?: number;
  onRequestRetry?: (attempt: number, maxRetries: number, error: Error) => void;
  requestRetryDelayMs?: (attempt: number) => number;
}) {
  return new TestProvider({
    apiKey: 'test-key',
    fetchFn: overrides.fetchFn,
    timeout: overrides.timeout ?? 60000,
    maxRetries: overrides.maxRetries ?? DEFAULT_REQUEST_MAX_RETRIES,
    onRequestRetry: overrides.onRequestRetry,
    requestRetryDelayMs: overrides.requestRetryDelayMs ?? (() => 0),
  });
}

function statusResponse(status: number): Response {
  return new Response(`error body ${status}`, { status });
}

/**
 * 模拟坏中继：立即返回响应头（非 2xx），但 body 永不完成，
 * 直到关联的 abort signal 触发（内部超时或用户取消）。
 */
function hangingBodyResponse(signal?: AbortSignal): Response {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve) => {
        const onAbort = (): void => {
          controller.error(new DOMException('The operation was aborted', 'AbortError'));
          resolve();
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  return new Response(stream, { status: 502, statusText: 'Bad Gateway' });
}

describe('fetchWithRetry 重试语义', () => {
  it.each([
    ['bad port', /port 2049/i],
    ['unknown scheme', /http.*https/i],
  ] as const)('reports the fetch configuration error %s immediately without exposing the URL', async (cause, message) => {
    const onRequestRetry = vi.fn();
    const fetchFn = vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause: new Error(cause) }));
    const provider = makeProvider({ fetchFn, onRequestRetry });
    const error = await provider.callFetch('https://private.invalid:2049/v1?token=secret', {}).catch(err => err);
    expect(error).toBeInstanceOf(ProviderRequestError);
    expect(error).toMatchObject({ attempts: 1, retriable: false, message: expect.stringMatching(message) });
    expect(error.message).not.toMatch(/private|secret/);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onRequestRetry).not.toHaveBeenCalled();
  });

  it('does not expose an invalid endpoint copied into an exception by the runtime', async () => {
    const provider = makeProvider({ fetchFn: fetch });
    const error = await provider.callFetch('http://private.invalid:77777/v1?token=secret', {}).catch(err => err);
    expect(error).toMatchObject({ attempts: 1, retriable: false, message: expect.stringMatching(/invalid api/i) });
    expect(error.message).not.toMatch(/private|secret/);
  });

  it('leaves transport failures eligible for retry', async () => {
    const fetchFn = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('ECONNRESET') }))
      .mockResolvedValueOnce(new Response('ok'));
    const response = await makeProvider({ fetchFn }).callFetch('https://a.invalid:8080/v1', {});
    expect(await response.text()).toBe('ok');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('retains native string rejections after the retry budget is exhausted', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue('transport closed');
    const provider = makeProvider({ fetchFn, maxRetries: 2 });
    await expect(provider.callFetch('http://x', {})).rejects.toMatchObject({
      retriable: true, message: expect.stringContaining('transport closed'),
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('honors cancellation even when a native transport returns a late success', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => {
      controller.abort();
      return new Response('late result');
    });
    const provider = makeProvider({ fetchFn, maxRetries: 2 });
    await expect(provider.callFetch('http://x', {}, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('sends the initial request once when retries are disabled', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
    const provider = makeProvider({ fetchFn, maxRetries: 0 });
    await expect(provider.callFetch('http://x', {})).resolves.toMatchObject({ ok: true });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('P1-10: 4xx（非 429）立即失败，不重试', async () => {
    const fetchMock = vi.fn().mockImplementation(() => statusResponse(401));
    const provider = makeProvider({ fetchFn: fetchMock as unknown as typeof fetch, maxRetries: 3 });

    await expect(provider.callFetch('http://x', { method: 'POST' })).rejects.toMatchObject({
      name: 'ProviderRequestError',
      status: 401,
      retriable: false,
    });
    // 旧实现会把 4xx 吞进 catch 重试 3 次；修复后只请求一次。
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('P1-10: 429 视为可重试，达到最大重试次数', async () => {
    // 每次调用返回全新 Response（Response body 只能被消费一次）
    const fetchMock = vi.fn().mockImplementation(() => statusResponse(429));
    const provider = makeProvider({ fetchFn: fetchMock as unknown as typeof fetch, maxRetries: 2 });

    await expect(provider.callFetch('http://x', { method: 'POST' })).rejects.toMatchObject({
      name: 'ProviderRequestError',
      status: 429,
      retriable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    { type: 'insufficient_quota' },
    { code: 'organization_spend_limit_exceeded', type: 'rate_limit_error' },
    { code: 'organization_usage_limit_exceeded' },
    { code: 'billing_hard_limit_reached' },
  ])('stops immediately on a quota-related 429: %j', async (error) => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(
      { error },
      { status: 429, headers: { 'x-request-id': 'quota-request' } },
    ));
    const onRequestRetry = vi.fn();
    const provider = makeProvider({ fetchFn, onRequestRetry });

    await expect(provider.callFetch('http://x', { method: 'POST' })).rejects.toMatchObject({
      status: 429,
      retriable: false,
      requestId: 'quota-request',
      attempts: 1,
    });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(onRequestRetry).not.toHaveBeenCalled();
  });

  it('P1-11: 超时与用户取消区分——超时重试并以可重试错误结束，而非 AbortError', async () => {
    // fetch 挂起直到内部超时控制器 abort（尊重 signal）。
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined;
          const onAbort = () =>
            reject(new DOMException('The operation was aborted', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        })
    );
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      timeout: 10,
      maxRetries: 2,
    });

    const err = await provider.callFetch('http://x', { method: 'POST' }).catch((e) => e);
    // 超时必须表现为可重试的 ProviderRequestError，而不是 AbortError「已取消」。
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect((err as ProviderRequestError).retriable).toBe(true);
    expect((err as Error).message).toContain('timed out');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('P1-11: 用户主动取消立即抛出 AbortError，不重试', async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal as AbortSignal | undefined;
          const onAbort = () =>
            reject(new DOMException('The operation was aborted', 'AbortError'));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort, { once: true });
        })
    );
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      timeout: 60000,
      maxRetries: 3,
    });

    const controller = new AbortController();
    const pending = provider.callFetch('http://x', { method: 'POST' }, controller.signal);
    // 让第一次 fetch 挂起后触发用户取消
    setTimeout(() => controller.abort(), 5);

    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    // 用户取消不应触发重试
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('非 2xx 响应 body 读取仍在超时保护内：坏中继只发响应头即挂起 → 可重试超时错误', async () => {
    // 坏中继：返回 502 但 body 永不结束，直到内部超时控制器 abort。
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) => hangingBodyResponse(init?.signal)
    );
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      timeout: 20,
      maxRetries: 1,
    });

    const err = await provider.callFetch('http://x', { method: 'POST' }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderRequestError);
    expect((err as ProviderRequestError).retriable).toBe(true);
    expect((err as Error).message).toContain('timed out');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('非 2xx 响应 body 读取期间用户取消 → 立即 AbortError，不重试', async () => {
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) => hangingBodyResponse(init?.signal)
    );
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      timeout: 60000,
      maxRetries: 3,
    });

    const controller = new AbortController();
    const pending = provider.callFetch('http://x', { method: 'POST' }, controller.signal);
    setTimeout(() => controller.abort(), 5);

    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('退避等待可取消：用户取消立即抛 AbortError，不等最长 30s 退避', async () => {
    const fetchMock = vi.fn().mockImplementation(() => statusResponse(429));
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      maxRetries: 3,
      requestRetryDelayMs: () => 5000,
    });

    const controller = new AbortController();
    const started = Date.now();
    const pending = provider.callFetch('http://x', { method: 'POST' }, controller.signal);
    setTimeout(() => controller.abort(), 10);

    const err = await pending.catch((e) => e);
    expect(err).toBeInstanceOf(DOMException);
    expect((err as DOMException).name).toBe('AbortError');
    expect(Date.now() - started).toBeLessThan(3000);
    // 只在首次请求后进入退避，取消打断后不应再发起第 2 次尝试
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('默认尝试 6 次，连接层失败耗尽后仍标记为瞬时错误并带 attempts 字段', async () => {
    const fetchMock = vi.fn().mockImplementation(() => {
      throw new Error('error sending request for url (https://opencode.ai/zen/go/v1/chat/completions)');
    });
    const provider = makeProvider({ fetchFn: fetchMock as unknown as typeof fetch });

    const err = (await provider.callFetch('http://x', { method: 'POST' }).catch((e) => e)) as
      ProviderRequestError;
    expect(fetchMock).toHaveBeenCalledTimes(DEFAULT_REQUEST_MAX_RETRIES);
    expect(err).toBeInstanceOf(ProviderRequestError);
    // 错误仍可手动重试。流层根据 attempts 判断 HTTP 预算是否已用尽。
    expect(err.retriable).toBe(true);
    expect(err.attempts).toBe(DEFAULT_REQUEST_MAX_RETRIES);
    expect(err.maxRetries).toBe(DEFAULT_REQUEST_MAX_RETRIES);
    expect(err.message).toContain(
      `Network error after ${DEFAULT_REQUEST_MAX_RETRIES} attempts`
    );
  });

  it('每次重试前调用 onRequestRetry，携带 attempt/maxRetries/错误', async () => {
    const fetchMock = vi.fn().mockImplementation(() => {
      throw new Error('boom');
    });
    const seen: Array<{ attempt: number; maxRetries: number; error: string }> = [];
    const provider = makeProvider({
      fetchFn: fetchMock as unknown as typeof fetch,
      maxRetries: 3,
      onRequestRetry: (attempt, maxRetries, error) => {
        seen.push({ attempt, maxRetries, error: error.message });
      },
    });

    await provider.callFetch('http://x', { method: 'POST' }).catch(() => undefined);
    expect(seen).toEqual([
      { attempt: 1, maxRetries: 3, error: 'boom' },
      { attempt: 2, maxRetries: 3, error: 'boom' },
    ]);
  });

  it('请求级退避封顶 30s', () => {
    expect(DEFAULT_REQUEST_RETRY_DELAYS_MS).toEqual([
      1000, 2000, 4000, 8000, 16000, 30000,
    ]);
    expect(defaultRequestRetryDelayMs(1)).toBe(1000);
    expect(defaultRequestRetryDelayMs(6)).toBe(30000);
    expect(defaultRequestRetryDelayMs(99)).toBe(30000);
  });
});
