import { describe, expect, it, vi } from 'vitest';
import type { IChatRequest, IChatStreamEvent } from '@codepapr/types';
import { ResponseProvider } from '../src/providers/ResponseProvider';
import { CODEPAPR_OPENCODE_USER_AGENT } from '../src/providers/opencodeGateway';

function createMockStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function sseResponse(...events: unknown[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('ResponseProvider', () => {
  it('instantiates with default base url', () => {
    const provider = new ResponseProvider({ apiKey: 'test-key' });
    expect(provider.name).toBe('response');
  });

  it.each([
    { cached: 1408, written: 0, output: 24, expected: [158, 24, 1408, 0] },
    { cached: 1408, written: 0, output: 24, relayUsage: { input_tokens: 1 }, expected: [158, 24, 1408, 0] },
    { cached: '1408', written: -3, output: -2, expected: [1566, 0, 0, 0] },
    { cached: 1600, written: 12.5, output: 24, expected: [0, 24, 1566, 0] },
  ])('normalizes Azure v1 terminal Responses usage ($cached read, relay summary: $relayUsage)', async ({
    cached, written, output, relayUsage, expected,
  }) => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(sseResponse({
      type: 'response.completed',
      usage: relayUsage,
      response: { id: 'azure-response', status: 'completed', usage: {
        input_tokens: 1566, output_tokens: output,
        input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
      } },
    }));
    const provider = new ResponseProvider({ apiKey: 'test-key', baseURL: 'https://fixture.openai.azure.com/openai/v1', fetchFn });

    const result = await provider.streamChat({ model: 'test-deployment', messages: [] }, vi.fn());

    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://fixture.openai.azure.com/openai/v1/responses');
    const [input, outputTokens, cachedTokens, writtenTokens] = expected;
    expect(result.usage).toEqual({ input_tokens: input, output_tokens: outputTokens,
      cache_read_input_tokens: cachedTokens, cache_creation_input_tokens: writtenTokens });
  });

  it('omits sampling in streamed Luna requests that use the default reasoning effort', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      sseResponse({ type: 'response.completed', response: { status: 'completed' } }),
    );
    const provider = new ResponseProvider({ apiKey: 'test-key', fetchFn });

    await provider.streamChat({
      model: 'gpt-6-luna',
      messages: [],
      temperature: 0.7,
      topP: 0.9,
    }, vi.fn());

    const payload = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));
    expect(payload).not.toHaveProperty('temperature');
    expect(payload).not.toHaveProperty('top_p');
  });

  it('uses Luna’s low effort for the legacy minimal preset', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ status: 'completed', output: [] }));
    const provider = new ResponseProvider({ apiKey: 'test-key', fetchFn });

    await provider.chat({
      model: 'gpt-6-luna',
      messages: [],
      thinking: { type: 'enabled', reasoningEffort: 'minimal' },
    });

    const payload = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body));
    expect(payload.reasoning).toEqual({ effort: 'low', summary: 'auto' });
  });

  it.each([
    {
      event: {
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'model_not_found', message: 'Model missing' } },
      },
      message: 'model_not_found: Model missing',
    },
    {
      event: { type: 'error', code: 'context_length_exceeded', message: 'Input is too long' },
      message: 'context_length_exceeded: Input is too long',
    },
    {
      event: {
        type: 'response.incomplete',
        response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } },
      },
      message: 'Responses API response was incomplete: content_filter',
    },
    {
      event: { type: 'response.done', response: { status: 'cancelled' } },
      message: 'Responses API response was cancelled by the server',
    },
  ])('ends on $event.type without reconnecting on a permanent error', async ({ event, message }) => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => sseResponse(event));
    const provider = new ResponseProvider({
      apiKey: 'test-key', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0,
    });
    const onEvent = vi.fn();

    await expect(provider.streamChat({ model: 'gpt-4o', messages: [] }, onEvent))
      .rejects.toMatchObject({ message, retriable: false });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('reconnects on a native transient Responses error', async () => {
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse({
        type: 'response.failed',
        response: { status: 'failed', error: { code: 'server_error', message: 'Try again' } },
      }))
      .mockResolvedValueOnce(sseResponse({ type: 'response.completed', response: { status: 'completed' } }));
    const provider = new ResponseProvider({
      apiKey: 'test-key', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0,
    });
    const onEvent = vi.fn();

    await expect(provider.streamChat({ model: 'gpt-4o', messages: [] }, onEvent))
      .resolves.toMatchObject({ choices: [{ finishReason: 'stop' }] });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'stream-restart', attempt: 1 }));
  });

  it('ends both retry layers immediately on a quota-related HTTP 429', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
      error: { code: 'project_spend_limit_exceeded', message: 'Project spend limit reached' },
    }, { status: 429 }));
    const provider = new ResponseProvider({
      apiKey: 'test-key', fetchFn, maxRetries: 2, requestRetryDelayMs: () => 0,
      streamMaxRetries: 1, streamRetryDelayMs: () => 0,
    });
    const onEvent = vi.fn();

    await expect(provider.streamChat({ model: 'gpt-4o', messages: [] }, onEvent))
      .rejects.toMatchObject({ status: 429, retriable: false, attempts: 1 });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('preserves the partial answer on response.incomplete and drops truncated tool calls', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(sseResponse(
      { type: 'response.output_text.delta', delta: 'Partial answer' },
      { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call-1', name: 'write' } },
      { type: 'response.function_call_arguments.delta', call_id: 'call-1', delta: '{"relativePath":"TerrainDemo.cs","content":"' },
      {
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: { output_tokens: 128 },
        },
      },
    ));
    const provider = new ResponseProvider({
      apiKey: 'test-key', fetchFn, streamMaxRetries: 0, requestBodyOverrides: { max_output_tokens: 128 },
    });
    const onEvent = vi.fn();

    const response = await provider.streamChat({ model: 'gpt-4o', messages: [], maxTokens: 4000 }, onEvent);

    expect(response.choices[0]).toMatchObject({
      finishReason: 'length',
      message: { content: 'Partial answer' },
      outputTruncation: { reason: 'max_output_tokens', maxOutputTokens: 128 },
    });
    expect(response.choices[0].message.toolCalls).toBeUndefined();
    expect(response.usage?.output_tokens).toBe(128);
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(['content-delta']);
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('prioritizes a compatible length finish over buffered tool calls', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(sseResponse(
      { choices: [{ delta: { tool_calls: [{ id: 'call-1', function: { name: 'write', arguments: '{"content":"' } }] } }] },
      { choices: [{ finish_reason: 'length' }] },
    ));
    const provider = new ResponseProvider({ apiKey: 'test-key', fetchFn, streamMaxRetries: 0 });
    const onEvent = vi.fn();

    const response = await provider.streamChat({ model: 'gpt-4o', messages: [] }, onEvent);

    expect(response.choices[0].finishReason).toBe('length');
    expect(response.choices[0].message.toolCalls).toBeUndefined();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves refusal text exactly once when streamed=%s', async (stream) => {
    const refusal = 'I cannot do that.';
    const completed = {
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal }] }],
    };
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(stream
      ? sseResponse(
        { type: 'response.refusal.delta', delta: 'I cannot ' },
        { type: 'response.refusal.delta', delta: 'do that.' },
        { type: 'response.refusal.done', refusal },
        { type: 'response.completed', response: completed },
      )
      : Response.json(completed));
    const provider = new ResponseProvider({ apiKey: 'test-key', fetchFn });
    const onEvent = vi.fn<(event: IChatStreamEvent) => void>();
    const request = { model: 'gpt-4o', messages: [] };

    const response = stream ? await provider.streamChat(request, onEvent) : await provider.chat(request);

    expect(response.choices[0]).toMatchObject({ finishReason: 'stop', message: { content: refusal } });
    if (stream) {
      const deltas = onEvent.mock.calls.map(([event]) => event)
        .filter((event) => event.type === 'content-delta');
      expect(deltas.map((event) => event.delta).join('')).toBe(refusal);
    }
  });

  it('performs non-streaming chat request and transforms response correctly', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_123',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            summary: 'Thinking about the answer...',
          },
          {
            type: 'message',
            role: 'assistant',
            content: [
              {
                type: 'output_text',
                text: 'Hello from Responses API!',
              },
            ],
          },
          {
            type: 'function_call',
            call_id: 'call_abc',
            name: 'get_weather',
            arguments: '{"city":"Beijing"}',
          },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 30,
          total_tokens: 80,
          input_tokens_details: {
            cached_tokens: 10,
          },
        },
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test-key',
      baseURL: 'https://api.openai.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const request: IChatRequest = {
      model: 'gpt-5.6-luna',
      messages: [
        { id: '1', role: 'system', content: 'You are an assistant', timestamp: Date.now() },
        { id: '2', role: 'user', content: 'What is the weather in Beijing?', timestamp: Date.now() },
      ],
      tools: [
        {
          name: 'get_weather',
          description: 'Get weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      ],
      thinking: {
        type: 'enabled',
        reasoningEffort: 'high',
      },
    };

    const res = await provider.chat(request);

    expect(fetchMock).toHaveBeenCalled();
    const calledUrl = fetchMock.mock.calls[0][0];
    expect(calledUrl).toBe('https://api.openai.com/v1/responses');

    const calledBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(calledBody.model).toBe('gpt-5.6-luna');
    expect(calledBody.thinking).toBeUndefined();
    expect(calledBody.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(calledBody.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    ]);

    expect(res.id).toBe('resp_123');
    expect(res.choices[0].message.content).toBe('Hello from Responses API!');
    expect(res.choices[0].message.reasoningContent).toBe('Thinking about the answer...');
    expect(res.choices[0].message.toolCalls).toHaveLength(1);
    expect(res.choices[0].message.toolCalls?.[0].name).toBe('get_weather');
    expect(res.choices[0].finishReason).toBe('tool_calls');
    expect(res.usage?.cache_read_input_tokens).toBe(10);
    expect(res.usage?.input_tokens).toBe(40);
    expect(res.usage?.output_tokens).toBe(30);
  });

  it('does not subtract top-level cache_read_input_tokens from already-uncached input_tokens', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_claude_style',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
        usage: {
          input_tokens: 50,
          output_tokens: 5,
          cache_read_input_tokens: 10,
        },
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://api.openai.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const res = await provider.chat({
      model: 'gpt-4o',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
    });

    expect(res.usage?.cache_read_input_tokens).toBe(10);
    expect(res.usage?.input_tokens).toBe(50);
  });

  it.each([
    {
      name: 'cache write with the top-level relay alias and TTL breakdown',
      details: {
        cached_tokens: 0,
        cache_write_tokens: 1136,
        cache_write_tokens_details: { ttl_30m_tokens: 1136, ttl_12h_tokens: 0 },
      },
      relayAlias: { cache_creation_input_tokens: 1136 },
      cacheRead: 0,
      cacheWrite: 1136,
    },
    {
      name: 'cache read',
      details: { cached_tokens: 1136, cache_write_tokens: 0 },
      relayAlias: {},
      cacheRead: 1136,
      cacheWrite: 0,
    },
    {
      name: 'cache write reported only as a TTL breakdown',
      details: { cached_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 1000, ttl_12h_tokens: 136 } },
      relayAlias: {},
      cacheRead: 0,
      cacheWrite: 1136,
    },
  ])('normalizes streamed Responses usage for $name without double counting', async ({
    details, relayAlias, cacheRead, cacheWrite,
  }) => {
    const provider = new ResponseProvider({
      apiKey: 'test-key',
      fetchFn: vi.fn<typeof fetch>().mockResolvedValue(sseResponse({
        type: 'response.completed',
        response: {
          id: 'test-usage',
          status: 'completed',
          usage: {
            input_tokens: 1139,
            output_tokens: 5,
            total_tokens: 1144,
            input_tokens_details: details,
            ...relayAlias,
          },
        },
      })),
    });
    const response = await provider.streamChat({ model: 'gpt-6-luna', messages: [] }, () => undefined);

    expect(response.usage).toEqual({
      input_tokens: 3,
      output_tokens: 5,
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: cacheWrite,
    });
  });

  it('handles streaming SSE events with text, reasoning, and function call arguments', async () => {
    const sseChunks = [
      'data: {"type":"response.created","response":{"id":"resp_stream_001"}}\n\n',
      'data: {"type":"response.reasoning_text.delta","delta":"Step 1..."}\n\n',
      'data: {"type":"response.reasoning_text.delta","delta":"Step 2..."}\n\n',
      'data: {"type":"response.output_item.added","item":{"id":"item_call_1","type":"function_call","call_id":"call_999","name":"read_file"}}\n\n',
      'data: {"type":"response.function_call_arguments.delta","call_id":"call_999","delta":"{\\"path\\": "}\n\n',
      'data: {"type":"response.function_call_arguments.delta","call_id":"call_999","delta":"\\"src/index.ts\\"}"}\n\n',
      'data: {"type":"response.output_text.delta","delta":"I am reading the file"}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_stream_001","status":"completed","usage":{"input_tokens":100,"output_tokens":40,"total_tokens":140}}}\n\n',
      'data: [DONE]\n\n',
    ];

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const events: IChatStreamEvent[] = [];
    const request: IChatRequest = {
      model: 'ep-test',
      messages: [{ id: '1', role: 'user', content: 'read index', timestamp: Date.now() }],
    };

    const res = await provider.streamChat(request, (e) => events.push(e));

    expect(fetchMock.mock.calls[0][0]).toBe('https://ark.cn-beijing.volces.com/api/v3/responses');

    const contentDeltas = events.filter((e) => e.type === 'content-delta');
    expect(contentDeltas.map((e) => (e as { delta: string }).delta).join('')).toBe('I am reading the file');

    const reasoningDeltas = events.filter((e) => e.type === 'reasoning-delta');
    expect(reasoningDeltas.map((e) => (e as { delta: string }).delta).join('')).toBe('Step 1...Step 2...');

    expect(res.choices[0].message.content).toBe('I am reading the file');
    expect(res.choices[0].message.reasoningContent).toBe('Step 1...Step 2...');
    expect(res.choices[0].message.toolCalls).toHaveLength(1);
    expect(res.choices[0].message.toolCalls?.[0].name).toBe('read_file');
    expect(res.choices[0].message.toolCalls?.[0].arguments).toEqual({ path: 'src/index.ts' });

    expect(events.some((e) => e.type === 'tool-call-start')).toBe(false);
  });

  it('default thinkingPayload (reasoning) omits thinking.type on Responses endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_ark',
        status: 'completed',
        output: [
          {
            type: 'reasoning',
            summary: [{ type: 'summary_text', text: 'Need to inspect the file first.' }],
          },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const res = await provider.chat({
      model: 'muse-spark-1.2-contributor',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: {
        type: 'enabled',
        reasoningEffort: 'max',
      },
    });

    const calledBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(calledBody.thinking).toBeUndefined();
    expect(calledBody.reasoning).toEqual({ effort: 'max', summary: 'auto' });
    expect(res.choices[0].message.reasoningContent).toBe('Need to inspect the file first.');
  });

  it('thinkingPayload both sends thinking.type plus reasoning.effort', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_both',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await provider.chat({
      model: 'doubao-1.5-pro-32k',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: {
        type: 'enabled',
        reasoningEffort: 'max',
        payload: 'both',
      },
    });

    const calledBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(calledBody.thinking).toEqual({ type: 'enabled' });
    expect(calledBody.reasoning).toEqual({ effort: 'max', summary: 'auto' });
  });

  it('thinkingPayload thinking sends only thinking.type', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_thinking',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await provider.chat({
      model: 'doubao-1.5-pro-32k',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: {
        type: 'enabled',
        reasoningEffort: 'high',
        payload: 'thinking',
      },
    });

    const calledBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(calledBody.thinking).toEqual({ type: 'enabled' });
    expect(calledBody.reasoning).toBeUndefined();
  });

  it('streams nested reasoning deltas and summary parts', async () => {
    const sseChunks = [
      'data: {"type":"response.created","response":{"id":"resp_nested"}}\n\n',
      'data: {"type":"response.reasoning_summary_part.added","part":{"type":"summary_text","text":"First "}}\n\n',
      'data: {"type":"response.reasoning_summary_text.delta","delta":{"text":"thought"}}\n\n',
      'data: {"type":"response.output_text.delta","delta":{"text":"answer"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_nested","status":"completed"}}\n\n',
      'data: [DONE]\n\n',
    ];

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const events: IChatStreamEvent[] = [];
    const res = await provider.streamChat({
      model: 'muse-spark-1.2-contributor',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: { type: 'enabled', reasoningEffort: 'high' },
    }, (e) => events.push(e));

    const reasoningDeltas = events.filter((e) => e.type === 'reasoning-delta');
    expect(reasoningDeltas.map((e) => (e as { delta: string }).delta).join('')).toBe('First thought');
    expect(res.choices[0].message.content).toBe('answer');
    expect(res.choices[0].message.reasoningContent).toBe('First thought');
  });

  it('throws ProviderRequestError on stream error events', async () => {
    const sseChunks = [
      'data: {"type":"error","error":{"message":"Invalid model endpoint","type":"invalid_request_error"}}\n\n',
    ];

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
      streamMaxRetries: 1,
    });

    await expect(
      provider.streamChat({
        model: 'test',
        messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      }, () => {})
    ).rejects.toThrow('Invalid model endpoint');
  });

  function okJsonProvider(
    fetchMock: ReturnType<typeof vi.fn>,
    baseURL = 'https://api.openai.com/v1',
  ): ResponseProvider {
    return new ResponseProvider({
      apiKey: 'sk-test',
      baseURL,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
  }

  function okJsonFetch(): ReturnType<typeof vi.fn> {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_ok',
        status: 'completed',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
      }),
    });
  }

  it('sends user-typed reasoning effort as-is (xhigh / max) and always asks for summary', async () => {
    const baseURL = 'https://relay.example.com/v1';
    const fetchMock = okJsonFetch();
    await okJsonProvider(fetchMock, baseURL).chat({
      model: 'muse-spark-1.2-contributor',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: { type: 'enabled', reasoningEffort: 'xhigh', payload: 'reasoning' },
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning).toEqual({
      effort: 'xhigh',
      summary: 'auto',
    });

    const maxMock = okJsonFetch();
    await okJsonProvider(maxMock, baseURL).chat({
      model: 'muse-spark-1.2-contributor',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: { type: 'enabled', reasoningEffort: 'max', payload: 'reasoning' },
    });
    expect(JSON.parse(maxMock.mock.calls[0][1].body).reasoning).toEqual({
      effort: 'max',
      summary: 'auto',
    });
  });

  it('defaults empty reasoning effort to medium', async () => {
    const fetchMock = okJsonFetch();
    await okJsonProvider(fetchMock).chat({
      model: 'gpt-5.6-luna',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: Date.now() }],
      thinking: { type: 'enabled', payload: 'reasoning' },
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).reasoning).toEqual({
      effort: 'medium',
      summary: 'auto',
    });
  });

  it('encodes history assistant replies as typed message items so later turns keep them', async () => {
    const fetchMock = okJsonFetch();
    await okJsonProvider(fetchMock).chat({
      model: 'muse-spark-1.2-contributor',
      messages: [
        { id: 'u1', role: 'user', content: '做个体检报告', timestamp: 1 },
        {
          id: 'a1',
          role: 'assistant',
          content: '体检完成 — 已修复 4 项',
          timestamp: 2,
        },
        {
          id: 'a2',
          role: 'assistant',
          content: '正在读 index.html',
          timestamp: 3,
          toolCalls: [{ id: 'call_read', name: 'read', arguments: { relativePath: 'index.html' } }],
        },
        {
          id: 't1',
          role: 'tool',
          content: '{"bytes":12}',
          timestamp: 4,
          toolResult: { toolCallId: 'call_read', success: true, result: { bytes: 12 } },
        },
        { id: 'u2', role: 'user', content: '按钮挤在一起了', timestamp: 5 },
      ],
    });

    const input = JSON.parse(fetchMock.mock.calls[0][1].body).input as unknown[];
    expect(input).toEqual([
      { role: 'user', content: '做个体检报告' },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '体检完成 — 已修复 4 项' }],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '正在读 index.html' }],
      },
      {
        type: 'function_call',
        call_id: 'call_read',
        name: 'read',
        arguments: JSON.stringify({ relativePath: 'index.html' }),
      },
      {
        type: 'function_call_output',
        call_id: 'call_read',
        output: '{"bytes":12}',
      },
      { role: 'user', content: '按钮挤在一起了' },
    ]);
  });

  it('merges fc_ item id and call_id into one complete tool call', async () => {
    const sseChunks = [
      'data: {"type":"response.output_item.added","item":{"id":"fc_01a01fbf","type":"function_call","call_id":"call_01a01fbf","name":"app_render"}}\n\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_01a01fbf","delta":"{\\"appId\\": "}\n\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_01a01fbf","delta":"\\"learning-health-report\\"}"}\n\n',
      'data: {"type":"response.output_item.done","item":{"id":"fc_01a01fbf","type":"function_call","call_id":"call_01a01fbf","name":"app_render","arguments":"{\\"appId\\":\\"learning-health-report\\"}"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_dup","status":"completed"}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });
    const events: IChatStreamEvent[] = [];
    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://api.openai.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      { model: 'muse-spark-1.2-contributor', messages: [{ id: '1', role: 'user', content: '精简', timestamp: 1 }] },
      (e) => events.push(e),
    );

    expect(res.choices[0].message.toolCalls).toEqual([
      {
        id: 'call_01a01fbf',
        name: 'app_render',
        arguments: { appId: 'learning-health-report' },
      },
    ]);
    expect(events.some((e) => e.type === 'tool-call-start')).toBe(false);
  });

  it('does not create a second empty-name tool when argument deltas arrive before output_item.added', async () => {
    const sseChunks = [
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_pre","delta":"{\\"title\\": "}\n\n',
      'data: {"type":"response.function_call_arguments.delta","item_id":"fc_pre","delta":"\\"report\\"}"}\n\n',
      'data: {"type":"response.output_item.added","item":{"id":"fc_pre","type":"function_call","call_id":"call_pre","name":"app_render"}}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_pre","status":"completed"}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });
    const events: IChatStreamEvent[] = [];
    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://api.openai.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      { model: 'muse-spark-1.2-contributor', messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }] },
      (e) => events.push(e),
    );

    expect(res.choices[0].message.toolCalls).toEqual([
      {
        id: 'call_pre',
        name: 'app_render',
        arguments: { title: 'report' },
      },
    ]);
    expect(events.some((e) => e.type === 'tool-call-start')).toBe(false);
  });

  it('emits reasoning and assistant text from a completed payload that had no deltas', async () => {
    const sseChunks = [
      'data: {"type":"response.completed","response":{"id":"resp_dump","status":"completed","output":[{"type":"reasoning","summary":"先看现有布局"},{"type":"message","role":"assistant","content":[{"type":"output_text","text":"已按 Canvas 风格精简"}]}]}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });
    const events: IChatStreamEvent[] = [];
    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://api.openai.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      { model: 'muse-spark-1.2-contributor', messages: [{ id: '1', role: 'user', content: '精简', timestamp: 1 }] },
      (e) => events.push(e),
    );

    expect(events.filter((e) => e.type === 'reasoning-delta')).toEqual([
      { type: 'reasoning-delta', delta: '先看现有布局' },
    ]);
    expect(events.filter((e) => e.type === 'content-delta')).toEqual([
      { type: 'content-delta', delta: '已按 Canvas 风格精简' },
    ]);
    expect(res.choices[0].message.reasoningContent).toBe('先看现有布局');
    expect(res.choices[0].message.content).toBe('已按 Canvas 风格精简');
  });

  // ── 7.3 截断守卫回归 ──────────────────────────────────────────────

  it('stream: partial content without any completion signal throws retriable error (not silent stop)', async () => {
    // 网关截断的典型形态：已发出部分内容，然后直接关连接——没有
    // response.completed，也没有 choices finish_reason。旧实现会放行
    // 半截内容并以 finishReason='stop' 返回；现在必须抛可重试错误。
    const sseChunks = [
      'data: {"type":"response.created","response":{"id":"resp_trunc"}}\n\n',
      'data: {"type":"response.output_text.delta","delta":"half of the answer"}\n\n',
    ];
    // 重试时每次调用都要拿到全新的流，否则第二次读同一条已锁定的流会报
    // "ReadableStream is locked"，掩盖真实的终止信号缺失错误。
    const fetchMock = vi.fn().mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    }));

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
      streamMaxRetries: 1,
      streamRetryDelayMs: () => 0,
    });

    await expect(
      provider.streamChat(
        { model: 'gpt-4o', messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }] },
        () => {},
      ),
    ).rejects.toThrow('Stream ended prematurely');
  });

  it('stream: response.completed with status incomplete maps to length (overrides tool_calls)', async () => {
    const sseChunks = [
      'data: {"type":"response.output_item.added","item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"read_file"}}\n\n',
      'data: {"type":"response.function_call_arguments.delta","call_id":"call_1","delta":"{\\"path\\": \\"src\\"}"}\n\n',
      'data: {"type":"response.output_text.delta","delta":"partial text"}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_inc","status":"incomplete","usage":{"input_tokens":10,"output_tokens":4000,"total_tokens":4010}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      {
        model: 'gpt-4o',
        messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
        maxTokens: 4000,
      },
      () => {},
    );

    // 截断证据优先：incomplete → length，绝不放行截断的 tool call。
    expect(res.choices[0].finishReason).toBe('length');
    expect(res.choices[0].message.content).toBe('partial text');
  });

  it('stream: done without status degrades to length when output tokens hit max_tokens', async () => {
    // 部分中转只发 response.done + usage、不带 status/finish_reason：
    // 与 OpenAIProvider 对齐，以输出 token 达顶作为截断证据。
    const sseChunks = [
      'data: {"type":"response.output_text.delta","delta":"answer"}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_nostatus","usage":{"input_tokens":10,"output_tokens":2048,"total_tokens":2058}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      {
        model: 'gpt-4o',
        messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
        maxTokens: 2048,
      },
      () => {},
    );

    expect(res.choices[0].finishReason).toBe('length');
  });

  it('stream: done without status and under budget is marked unknown (never fake stop)', async () => {
    const sseChunks = [
      'data: {"type":"response.output_text.delta","delta":"answer"}\n\n',
      'data: {"type":"response.completed","response":{"id":"resp_nostatus2","usage":{"input_tokens":10,"output_tokens":12,"total_tokens":22}}}\n\n',
      'data: [DONE]\n\n',
    ];
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: createMockStream(sseChunks),
    });

    const res = await new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    }).streamChat(
      { model: 'gpt-4o', messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }] },
      () => {},
    );

    expect(res.choices[0].finishReason).toBe('unknown');
  });

  it('non-stream: status incomplete maps to length even when tool_calls present', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_inc_ns',
        status: 'incomplete',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'cut off' }],
          },
          {
            type: 'function_call',
            call_id: 'call_trunc',
            name: 'write_file',
            arguments: '{"path":"a.txt","content":"par',
          },
        ],
        usage: { input_tokens: 5, output_tokens: 4096, total_tokens: 4101 },
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const res = await provider.chat({
      model: 'gpt-4o',
      messages: [{ id: '1', role: 'user', content: 'write a file', timestamp: 1 }],
      maxTokens: 4096,
    });

    expect(res.choices[0].finishReason).toBe('length');
  });

  it('non-stream: failed status throws retriable ProviderRequestError', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_failed',
        status: 'failed',
        output: [],
        error: { message: 'generation exceeded max length', type: 'server_error' },
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    await expect(
      provider.chat({
        model: 'gpt-4o',
        messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
      }),
    ).rejects.toThrow('generation exceeded max length');
  });

  it('non-stream: missing status is marked unknown instead of fake stop', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_nostatus_ns',
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'ok' }],
          },
        ],
      }),
    });

    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const res = await provider.chat({
      model: 'gpt-4o',
      messages: [{ id: '1', role: 'user', content: 'hi', timestamp: 1 }],
    });

    expect(res.choices[0].finishReason).toBe('unknown');
  });
});

describe('ResponseProvider: OpenCode Go gateway contract', () => {
  // 真实事故回归测试：OpenCode Go 端点强制要求 x-opencode-session，
  // 缺失时所有请求 400 MissingSessionID（整个 opencode 配置不可用）。
  // 契约：命中 opencode 域名必带头 + prompt_cache_key/store；其余网关零注入。
  function okFetch() {
    return vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({
        id: 'resp_1',
        status: 'completed',
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      }),
    });
  }
  const chat = { model: 'muse', messages: [{ id: '1', role: 'user' as const, content: 'hi', timestamp: 1 }] };

  it('injects session/client headers and cache fields for opencode.ai endpoints', async () => {
    const fetchMock = okFetch();
    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://opencode.ai/zen/go/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await provider.chat(chat);

    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers['x-opencode-session']).toMatch(/\S/);
    expect(init.headers['x-opencode-client']).toBe('codepapr');
    expect(init.headers['User-Agent']).toBe(CODEPAPR_OPENCODE_USER_AGENT);
    const body = JSON.parse(init.body);
    expect(body.prompt_cache_key).toBe(true);
    expect(body.store).toBe(false);
  });

  it('honors an explicit sessionId for stable conversation routing', async () => {
    const fetchMock = okFetch();
    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://opencode.ai/zen/go/v1',
      sessionId: 'sess-fixed',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await provider.chat(chat);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers['x-opencode-session']).toBe('sess-fixed');
  });

  it('keeps session id stable across per-turn provider rebuilds', async () => {
    // 真实事故回归：agentRuntime 每个回合重建 provider。缺省随机 id 会让
    // 同一对话在网关眼里变成多个会话，会话级缓存路由失效。接线对话级
    // sessionId 后，不同实例必须发出完全相同的路由头。
    const fetchA = okFetch();
    const fetchB = okFetch();
    const opts = {
      apiKey: 'sk-test',
      baseURL: 'https://opencode.ai/zen/go/v1',
      sessionId: 'conv-42',
    };
    await new ResponseProvider({ ...opts, fetchFn: fetchA as unknown as typeof fetch }).chat(chat);
    await new ResponseProvider({ ...opts, fetchFn: fetchB as unknown as typeof fetch }).chat(chat);
    const a = fetchA.mock.calls[0][1] as { headers: Record<string, string> };
    const b = fetchB.mock.calls[0][1] as { headers: Record<string, string> };
    expect(a.headers['x-opencode-session']).toBe('conv-42');
    expect(b.headers['x-opencode-session']).toBe(a.headers['x-opencode-session']);
  });

  it('sends no opencode headers or cache fields to other gateways', async () => {
    const fetchMock = okFetch();
    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    await provider.chat(chat);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers['x-opencode-session']).toBeUndefined();
    expect(init.headers['x-opencode-client']).toBeUndefined();
    expect(init.headers['User-Agent']).toBeUndefined();
    const body = JSON.parse(init.body);
    expect(body.prompt_cache_key).toBeUndefined();
    expect(body.store).toBeUndefined();
  });

  it('appends extraHeaders without ever overriding built-in headers', async () => {
    const fetchMock = okFetch();
    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://opencode.ai/zen/go/v1',
      sessionId: 'sess-fixed',
      fetchFn: fetchMock as unknown as typeof fetch,
      extraHeaders: {
        'X-Tenant-Id': 'acme',
        'x-opencode-session': 'hijacked',
        'X-OPENCODE-CLIENT': 'hijacked',
        Authorization: 'Bearer evil',
        'Content-Type': 'text/plain',
        'User-Agent': 'hijacked',
        '  ': 'blank key ignored',
        'blank-value': '  ',
      },
    });
    await provider.chat(chat);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers['X-Tenant-Id']).toBe('acme');
    expect(init.headers['x-opencode-session']).toBe('sess-fixed');
    expect(init.headers['x-opencode-client']).toBe('codepapr');
    expect(init.headers['Authorization']).toBe('Bearer sk-test');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(init.headers['User-Agent']).toBe(CODEPAPR_OPENCODE_USER_AGENT);
    expect(init.headers['blank-value']).toBeUndefined();
    expect(Object.keys(init.headers).some((k) => k.trim() === '')).toBe(false);
  });

  it('lets extraHeaders carry x-opencode-* through custom-domain proxies', async () => {
    // 经自定义域名反代 OpenCode Go 网关时，域名门控识别不到内置注入，
    // 用户必须能显式配置会话头（此时没有内置同名头，合并自然生效）。
    const fetchMock = okFetch();
    const provider = new ResponseProvider({
      apiKey: 'sk-test',
      baseURL: 'https://proxy.example.com/v1',
      fetchFn: fetchMock as unknown as typeof fetch,
      extraHeaders: { 'x-opencode-session': 'proxy-session' },
    });
    await provider.chat(chat);
    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers['x-opencode-session']).toBe('proxy-session');
  });
});
