import { describe, expect, it, vi } from 'vitest';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { DeepSeekProvider } from '../src/providers/DeepSeekProvider';
import { ClaudeProvider } from '../src/providers/ClaudeProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const request = { model: 'test', messages: [] };
const providers = [
  { Provider: OpenAIProvider, terminal: '[DONE]' },
  { Provider: DeepSeekProvider, terminal: '[DONE]' },
  { Provider: ClaudeProvider, terminal: '{"type":"message_stop"}' },
  { Provider: ResponseProvider, terminal: '{"type":"response.completed","response":{"status":"completed"}}' },
];

describe.each([{ Provider: OpenAIProvider }, { Provider: DeepSeekProvider }, { Provider: ResponseProvider }])(
  '$Provider.name compatible choices', ({ Provider }) => {
  it('does not merge an alternate candidate into the selected streamed answer or tool calls', async () => {
    const fetchFn = async () => new Response('data: ' + JSON.stringify({ choices: [
      { index: 0, delta: { content: 'selected' }, finish_reason: 'stop' },
      { index: 1, delta: { content: 'other', tool_calls: [
        { index: 0, id: 'w', function: { name: 'write', arguments: '{}' } },
      ] }, finish_reason: 'tool_calls' },
    ] }) + '\n\ndata: [DONE]\n\n');
    const provider = new Provider({ apiKey: 'test', fetchFn });
    const response = await provider.streamChat(request, vi.fn());
    expect(response.choices[0].message.content).toBe('selected');
    expect(response.choices[0].message.toolCalls).toBeUndefined();
    expect(response.choices[0].finishReason).toBe('stop');
  });
});

describe.each([{ Provider: OpenAIProvider }, { Provider: DeepSeekProvider }])('$Provider.name output limits', ({ Provider }) => {
  it.each(['length', undefined])('discards unfinished calls on non-streaming finish_reason=%s', async finish_reason => {
    const provider = new Provider({
      apiKey: 'test', requestBodyOverrides: { max_completion_tokens: 64 },
      fetchFn: async () => Response.json({
        choices: [{ finish_reason, message: { content: 'partial', tool_calls: [
          { id: 'w', function: { name: 'write', arguments: '{"content":"half"' } },
        ] } }],
        usage: { completion_tokens: finish_reason ? 32 : 64 },
      }),
    });
    const choice = (await provider.chat(request)).choices[0];
    expect(choice.finishReason).toBe('length');
    expect(choice.message.toolCalls).toBeUndefined();
    expect(choice.outputTruncation?.maxOutputTokens).toBe(64);
  });
});

describe.each(providers)('$Provider.name response lifecycle', ({ Provider, terminal }) => {
  it('retries an interrupted response body when only the transport was aborted', async () => {
    const failed = new ReadableStream({
      start(controller) { controller.error(new DOMException('Connection closed', 'AbortError')); },
    });
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(failed))
      .mockResolvedValueOnce(new Response('data: ' + terminal + '\n\n'));
    const provider = new Provider({ apiKey: 'test', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0 });
    const caller = new AbortController();
    await provider.streamChat(request, vi.fn(), caller.signal);
    expect(caller.signal.aborted).toBe(false);
    expect(failed.locked).toBe(false);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('reports a JSON error behind HTTP 200 without reconnecting (stream=%s)', async stream => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'Too long' },
    }));
    const provider = new Provider({ apiKey: 'test', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0 });
    const pending = stream ? provider.streamChat(request, vi.fn()) : provider.chat(request);
    await expect(pending).rejects.toMatchObject({
      name: 'ProviderRequestError', retriable: false, message: expect.stringContaining('context_length_exceeded'),
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('does not retry quota errors encoded in a rate-limit event', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
      'data: {"type":"error","error":{"type":"rate_limit_error","code":"insufficient_quota","message":"quota"}}\n\n',
    ));
    const provider = new Provider({ apiKey: 'test', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0 });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ retriable: false });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('finishes on the terminal event even if the transport stays open', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + terminal + '\r\n\r\n'));
      },
      cancel,
    });
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    const provider = new Provider({ apiKey: 'test', fetchFn, idleTimeoutMs: 100, streamMaxRetries: 0 });
    await provider.streamChat(request, vi.fn());
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('releases the transport after a terminal provider error', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"type":"error","error":{"type":"invalid_request_error","message":"bad request"}}\n\n',
        ));
      },
      cancel,
    });
    const provider = new Provider({
      apiKey: 'test', fetchFn: async () => new Response(body), streamMaxRetries: 0,
    });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ retriable: false });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it.each([true, false])('distinguishes caller cancellation (%s) from a stalled HTTP 200 body', async (abort) => {
    const controller = new AbortController();
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async (_, init) => new Response(
      new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener('abort', () => {
            stream.error(new DOMException('Aborted', 'AbortError'));
          });
          if (abort) queueMicrotask(() => controller.abort());
        },
      }),
    ));
    const provider = new Provider({ apiKey: 'test', fetchFn, timeout: 20, maxRetries: 1 });
    await expect(provider.chat(request, controller.signal)).rejects.toMatchObject(abort
      ? { name: 'AbortError' }
      : { name: 'ProviderRequestError', retriable: true, message: expect.stringContaining('timed out') });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});
