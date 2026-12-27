import { expect, it, vi } from 'vitest';
import { Agent, ImmutablePrefix, Session, ToolRegistry } from '@codepapr/core';
import type { IChatStreamEvent } from '@codepapr/types';
import { CacheValidator, OpenAIProvider, RequestBuilder, ResponseProvider } from '../src';

function simulatedAgent(fetchFn: typeof globalThis.fetch, Provider: typeof OpenAIProvider | typeof ResponseProvider = OpenAIProvider) {
  const provider = new Provider({
    apiKey: 'test', maxRetries: 2, streamRetryDelayMs: () => 0, requestRetryDelayMs: () => 0, fetchFn,
  });
  const tool = { name: 'inspect', description: 'Check an item', parameters: { type: 'object' as const, properties: {} } };
  const prefix = new ImmutablePrefix({
    systemPrompt: 'Offline test', tools: [tool], model: 'mock', parameters: { temperature: 0.7, topP: 1 },
  });
  const toolRegistry = new ToolRegistry();
  const inspect = vi.fn(async () => ({ content: 'checked' }));
  toolRegistry.register(tool, inspect);
  const session = new Session({ sessionId: 'offline', prefix, toolRegistry });
  const agent = new Agent({
    session, provider, providerName: provider instanceof ResponseProvider ? 'response' : 'openai', maxToolRounds: 2,
    requestBuilder: new RequestBuilder(), cacheValidator: new CacheValidator(),
  });
  const events: IChatStreamEvent[] = [];
  const chat = () => agent.chat('review', event => events.push(event));
  return { chat, inspect, events, session };
}

function toolResponse(id: string, complete: boolean) {
  return new Response('data: ' + JSON.stringify({
    choices: [{ delta: { tool_calls: [{
      index: 0, id, type: 'function', function: { name: 'inspect', arguments: '{}' },
    }] }, finish_reason: complete ? 'tool_calls' : null }],
    usage: { prompt_tokens: 41, completion_tokens: 7 },
  }) + '\n\n');
}

it('retries a dropped stream and a temporary HTTP failure without executing partial calls or double counting usage', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(toolResponse('discard', false))
    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(toolResponse('accepted', true))
    .mockResolvedValueOnce(new Response('data: ' + JSON.stringify({
      choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 52, completion_tokens: 4 },
    }) + '\n\n'));
  const { chat, inspect, events, session } = simulatedAgent(fetchFn);
  const result = await chat();
  expect(result.content).toBe('done');
  expect(fetchFn).toHaveBeenCalledTimes(4);
  expect(inspect).toHaveBeenCalledOnce();
  expect(events.filter(e => e.type === 'stream-restart' || e.type === 'request-retry').map(e => e.type))
    .toEqual(['stream-restart', 'request-retry']);
  expect(events.flatMap(e => e.type === 'tool-call-start' ? [e.toolCallId] : [])).toEqual(['accepted']);
  expect(session.logStore.getAllMessages().flatMap(m => m.toolResult?.toolCallId ?? [])).toEqual(['accepted']);
  const usage = { calls: 2, newInputTokens: 93, outputTokens: 11 };
  expect(result.cacheStats).toMatchObject(usage);
  expect(session.getAggregateStats()).toMatchObject(usage);
});

it('does not replay a completed tool round when the next connection budget expires', async () => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(toolResponse('accepted', true))
    .mockRejectedValue(new TypeError('lost connection'));
  const { chat, inspect, events, session } = simulatedAgent(fetchFn);
  await expect(chat()).rejects.toMatchObject({ attempts: 2, retriable: true });
  expect(fetchFn).toHaveBeenCalledTimes(3);
  expect(inspect).toHaveBeenCalledOnce();
  expect(events.filter(e => e.type === 'stream-restart')).toHaveLength(0);
  expect(events.filter(e => e.type === 'request-retry')).toHaveLength(1);
  expect(session.getAggregateStats()).toMatchObject({ calls: 1, newInputTokens: 41, outputTokens: 7 });
});

it.each([false, true])('validates duplicate Responses IDs before dispatch and accounts once per reply (identical=%s)', async identical => {
  const complete = (output: unknown[]) => new Response('data: ' + JSON.stringify({
    type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 20, output_tokens: 5 } },
  }) + '\n\n');
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(complete(
    ['a', identical ? 'a' : 'b'].map((path, i) => ({
      type: 'function_call', id: 'item' + i, call_id: 'duplicate', name: 'inspect', arguments: JSON.stringify({ path }),
    })),
  )).mockResolvedValueOnce(complete([{ type: 'message', role: 'assistant', content: 'done' }]));
  const { chat, inspect, session } = simulatedAgent(fetchFn, ResponseProvider);
  if (identical) await expect(chat()).resolves.toMatchObject({ content: 'done' });
  else await expect(chat()).rejects.toThrow(/重复的工具调用 ID/);
  expect(fetchFn).toHaveBeenCalledTimes(identical ? 2 : 1);
  expect(inspect).toHaveBeenCalledTimes(identical ? 1 : 0);
  expect(session.getAggregateStats()).toMatchObject({ calls: identical ? 2 : 1 });
});
