import { describe, expect, it, vi } from 'vitest';
import { Agent, ImmutablePrefix, Session, ToolRegistry } from '@codepapr/core';
import type { IChatRequest, IChatResponse, IChatStreamEvent, ILLMProvider } from '@codepapr/types';
import { CacheValidator, RequestBuilder } from '../src';

function answer(content: string): IChatResponse {
  return { id: 'final', choices: [{ message: { role: 'assistant', content }, finishReason: 'stop' }] };
}

function fetchPage(url: string, index: number): IChatResponse {
  const id = String(index);
  const toolCalls = [{ id, name: 'webfetch', arguments: { url } }];
  return { id, choices: [{ message: { role: 'assistant', content: '', toolCalls }, finishReason: 'tool_calls' }] };
}

function setup(respond: (request: IChatRequest, index: number) => IChatResponse, maxToolRounds = 500) {
  const tool = { name: 'webfetch', description: 'fetch', parameters: { type: 'object' as const, properties: {} } };
  const prefix = new ImmutablePrefix({
    systemPrompt: '助手', tools: [tool], model: 'mock', parameters: { temperature: 0.7, topP: 1 },
  });
  const toolRegistry = new ToolRegistry();
  const fetch = vi.fn(async ({ url }: Record<string, unknown>) => ({ content: String(url).repeat(1200) }));
  toolRegistry.register(tool, fetch);
  const requests: IChatRequest[] = [];
  const provider: ILLMProvider = {
    name: 'mock', models: ['mock'], validate: () => true,
    async chat(request) {
      requests.push(request);
      return respond(request, requests.length - 1);
    },
  };
  const session = new Session({ sessionId: 'test', prefix, toolRegistry });
  const agent = new Agent({
    session, provider, providerName: 'deepseek', maxToolRounds,
    requestBuilder: new RequestBuilder(), cacheValidator: new CacheValidator(),
    toolContextConfig: { defaultMode: 'auto', overrides: {}, summaryMaxChars: 500, autoThresholdChars: 5000 },
  });
  const events: IChatStreamEvent[] = [];
  const chat = (signal?: AbortSignal) => agent.chat('研究交易方案', event => events.push(event), undefined, signal);
  return { chat, fetch, requests, events, log: session.logStore };
}

describe('Agent tool loops with real request and cache validation', () => {
  it.each([['salary-cap'], ['salary-cap', 'roster'], ['roster', 'salary-cap', 'picks']].map(urls => ({ urls })))(
    'breaks repeated $urls and returns a tool-free answer with recent pages intact',
    async ({ urls }) => {
      const { chat, requests, fetch, events, log } = setup((req, i) =>
        req.tools ? fetchPage(urls[i % urls.length]!, i) : answer('交易建议'));
      const result = await chat();
      const rounds = urls.length * 3;
      expect(fetch).toHaveBeenCalledTimes(rounds);
      expect(requests).toHaveLength(rounds + 1);
      const last = requests.at(-1)!;
      expect(last.tools).toBeUndefined();
      expect(last.messages.at(-1)?.content).toContain('工具现已关闭');
      for (const url of urls) {
        expect(last.messages.filter(m => m.content.includes(url.repeat(1200)))).toHaveLength(1);
      }
      expect(events).toContainEqual({ type: 'tool-rounds-stopped', reason: 'repetition', rounds });
      expect(result.content).toBe('交易建议');
      expect(log.validate()).toBe(true);
      expect(log.getAllMessages().filter(m => m.role === 'user')).toHaveLength(1);
    }
  );

  it('stops at the configured limit, then restores tools on the next turn', async () => {
    const { chat, requests, events } = setup((req, i) =>
      req.tools && i < 2 ? fetchPage('page-' + i, i) : answer('总结'), 2);
    expect((await chat()).content).toBe('总结');
    expect(events).toContainEqual({ type: 'tool-rounds-stopped', reason: 'limit', rounds: 2 });
    await chat();
    expect(requests.map(req => !!req.tools)).toEqual([true, true, false, true]);
  });

  it.each(['empty', 'unexpected tools'])('never executes tools or silently finishes on %s', async mode => {
    const { chat, requests, fetch, log } = setup((req, i) =>
      req.tools || mode === 'unexpected tools' ? fetchPage('roster', i) : answer(' '), 1);
    const result = await chat();
    expect(result.content).toContain('任务尚未完成');
    expect(result.toolCalls).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(2);
    expect(log.getAllMessages().at(-1)?.content).toBe(result.content);
  });

  it('permits polling that produces fresh data', async () => {
    const { chat, fetch, events } = setup((_, i) => i < 7 ? fetchPage('status', i) : answer('成功'));
    let count = 0;
    fetch.mockImplementation(async () => ({ content: String(count++) }));
    expect((await chat()).content).toBe('成功');
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(events.some(e => e.type === 'tool-rounds-stopped')).toBe(false);
  });

  it('respects user cancellation on the last allowed tool round', async () => {
    const controller = new AbortController();
    const { chat, fetch, requests, events } = setup((_, i) => fetchPage('status', i), 1);
    fetch.mockImplementation(async () => {
      controller.abort();
      return { content: 'cancelled' };
    });
    await chat(controller.signal);
    expect(requests).toHaveLength(1);
    expect(events.some(e => e.type === 'tool-rounds-stopped')).toBe(false);
  });
});
