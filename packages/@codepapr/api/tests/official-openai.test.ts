import { describe, expect, it, vi } from 'vitest';
import type { IChatRequest } from '@codepapr/types';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const tools = [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: {} } }];

async function payload(
  api: 'chat' | 'response',
  request: Partial<IChatRequest>,
  baseURL = 'https://api.openai.com/v1',
) {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json(api === 'chat'
    ? { id: 'chat', choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }
    : { status: 'completed', output: [] }));
  const Provider = api === 'chat' ? OpenAIProvider : ResponseProvider;
  await new Provider({ apiKey: 'test', fetchFn, baseURL }).chat({
    model: 'gpt-6-luna', messages: [], temperature: 0.7, topP: 0.9, ...request,
  });
  return JSON.parse(String(fetchFn.mock.calls[0][1]?.body));
}

describe('official OpenAI model fields', () => {
  it.each([
    ['gpt-6.3-astra', 'none', 'low', 'low'],
    ['gpt-6.3-astra-2026-12-01', 'minimal', 'low', 'low'],
    ['ft:gpt-6.3-astra:team:sample', 'max', 'xhigh', 'max'],
    ['gpt-6.3-astra', 'medium', 'medium', 'medium'],
    ['gpt-6-luna', 'minimal', 'low', 'low'],
    ['gpt-6-luna', 'unrecognized', undefined, 'medium'],
    ['gpt-5.4', 'minimal', 'low', 'low'],
  ] as const)('adapts %s %s to each endpoint', async (model, effort, chat, response) => {
    const request = { model, thinking: { type: 'enabled' as const, reasoningEffort: effort } };
    const a = await payload('chat', request);
    const b = await payload('response', request);
    expect(a.reasoning_effort).toBe(chat);
    expect(b.reasoning).toEqual({ effort: response, summary: 'auto' });
    for (const body of [a, b]) {
      expect(body).not.toHaveProperty('temperature');
      expect(body).not.toHaveProperty('top_p');
    }
  });

  it.each([undefined, 'high'])('keeps Luna function calls valid even with %s reasoning', async (effort) => {
    const thinking = effort ? { type: 'enabled' as const, reasoningEffort: effort } : undefined;
    const request = { tools, thinking, model: 'gpt-6-luna-2026-10-28' };
    const chat = await payload('chat', request);
    expect(chat.tools).toHaveLength(1);
    expect(chat).not.toHaveProperty('temperature');
    expect(chat).not.toHaveProperty('top_p');
    expect(chat.reasoning_effort).toBe('none');
    expect((await payload('chat', { ...request, tools: [] })).reasoning_effort).toBe(effort);
    expect((await payload('response', request)).reasoning?.effort).toBe(effort);
  });

  it('honors disabled Luna reasoning without requesting a summary', async () => {
    const thinking = { type: 'disabled' as const, reasoningEffort: 'max' };
    expect((await payload('chat', { thinking })).reasoning_effort).toBe('none');
    expect(await payload('response', { thinking })).toMatchObject({
      reasoning: { effort: 'none' }, temperature: 0.7, top_p: 0.9,
    });
  });

  it.each(['gpt-6-luna', 'gpt-6.3-astra'])('preserves gateway values for %s', async model => {
    const url = 'https://api.openai.com.gateway.test/v1';
    const request: IChatRequest = {
      model, messages: [], tools, thinking: { type: 'enabled', reasoningEffort: 'vendor-value', payload: 'both' },
    };
    expect((await payload('chat', request, url)).reasoning_effort).toBe('vendor-value');
    expect((await payload('response', request, url)).reasoning.effort).toBe('vendor-value');
  });
});
