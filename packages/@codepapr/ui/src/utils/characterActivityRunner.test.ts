import { invoke } from '@tauri-apps/api/core';
import type { IChatRequest, IChatResponse } from '@codepapr/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { buildFastProviderInstance, buildProviderInstance } from '../store/internals/providerFactory';
import { runCharacterActivity, type CharacterActivityRunInput } from './characterActivityRunner';
import { createEmptyCharacter } from './characterTypes';

const { chat } = vi.hoisted(() => ({ chat: vi.fn<(request: IChatRequest, signal?: AbortSignal) => Promise<IChatResponse>>() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../store/internals/providerFactory', () => ({
  buildFastProviderInstance: vi.fn(() => ({ chat, validate: () => true })),
  buildProviderInstance: vi.fn(() => ({ chat, validate: () => true })),
}));

const defaults: CharacterActivityRunInput = {
  character: { ...createEmptyCharacter(), name: 'Ada', personality: 'Curious and concise' },
  objective: 'Follow public spaceflight news',
  history: [{ summary: 'Read last week’s outlook.', completedAt: 1 }],
  settings: {
    ...DEFAULT_SETTINGS,
    apiMode: 'custom', apiFormat: 'openai', provider: 'openai',
    baseURL: 'https://model.example/v1', apiKey: 'fixture-key', model: 'role-model', lang: 'en',
    requestBodyOverrides: { max_tokens: 10_000 },
  },
  now: 1,
  allowWeb: false,
};

function response(content: string, usage?: IChatResponse['usage']): IChatResponse {
  return { id: 'fixture', choices: [{ message: { role: 'assistant', content }, finishReason: 'stop' }], ...(usage ? { usage } : {}) };
}

function toolResponse(name: string, args: Record<string, unknown>, inputTokens = 120): IChatResponse {
  return {
    id: 'fixture-tool',
    choices: [{
      message: { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name, arguments: args }] },
      finishReason: 'tool_calls',
    }],
    usage: { input_tokens: inputTokens, output_tokens: 20 },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  chat.mockReset();
  vi.mocked(invoke).mockReset();
});

describe('autonomous character activity', () => {
  it('lets the role rest, keeps card/history bounded, and exposes exact usage and given rates', async () => {
    chat.mockResolvedValue(response('{"status":"resting","summary":"Nothing new today.","nextIntervalMinutes":9999}', {
      input_tokens: 101, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 24,
    }));
    const result = await runCharacterActivity({
      ...defaults,
      character: { ...defaults.character, avatarDataUrl: 'private-avatar', avatarPath: '/private/asset' },
      pricing: {
        inputUsdPerMillion: 1, cachedInputUsdPerMillion: 0.1, cacheWriteUsdPerMillion: 1.5, outputUsdPerMillion: 2,
      },
    });
    expect(result).toMatchObject({
      status: 'resting', summary: 'Nothing new today.', nextIntervalMinutes: 1440, sources: [],
      usage: { calls: 1, inputTokens: 116, cachedInputTokens: 10, cacheWriteTokens: 5, outputTokens: 24, totalTokens: 140 },
    });
    expect(result.costUsd).toBeCloseTo(0.0001575, 12);
    expect(chat).toHaveBeenCalledTimes(1);
    const request = chat.mock.calls[0]![0];
    expect(request.tools).toBeUndefined();
    expect(request.maxTokens).toBeLessThanOrEqual(512);
    expect(request.messages[1]?.content).toContain('Follow public spaceflight news');
    expect(request.messages[1]?.content).toContain('last week');
    expect(request.messages[1]?.content).not.toMatch(/private-avatar|private\/asset/);
    expect(buildProviderInstance).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 1, requestBodyOverrides: undefined }));
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the main credential on its configured endpoint and uses a separately keyed fast model', async () => {
    chat.mockResolvedValue(response('{"status":"completed","summary":"Reviewed prior notes."}'));
    const settings = {
      ...defaults.settings,
      compactionModel: 'fast' as const, fastModelEnabled: true, fastModel: 'fast-fixture',
      fastApiMode: 'custom' as const, fastApiFormat: 'openai' as const,
      fastBaseURL: 'https://other-provider.example/v1', fastApiKey: '',
      extraHeaders: { 'X-Primary-Secret': 'dummy' },
    };
    await runCharacterActivity({ ...defaults, settings });
    expect(buildFastProviderInstance).not.toHaveBeenCalled();
    expect(chat.mock.calls[0]![0].model).toBe('role-model');
    await runCharacterActivity({ ...defaults, settings: { ...settings, fastApiKey: 'fast-fixture-key' } });
    expect(buildFastProviderInstance).toHaveBeenCalledWith(expect.objectContaining({
      fastApiKey: 'fast-fixture-key', extraHeaders: undefined, fastRequestBodyOverrides: undefined, maxRetries: 1,
    }));
    expect(chat.mock.calls[1]![0].model).toBe('fast-fixture');
  });

  it('uses only native read-only tools and cites an observed HTTP(S) source', async () => {
    chat.mockResolvedValueOnce(toolResponse('websearch', { query: 'spaceflight updates' }));
    chat.mockResolvedValueOnce(response(JSON.stringify({
      status: 'completed', summary: 'Found a public update.',
      sources: ['https://example.com/article', 'file:///private/file', 'https://never-seen.example.com/'],
    }), { input_tokens: 160, output_tokens: 30 }));
    vi.mocked(invoke).mockResolvedValue({ results: [
      { url: 'https://example.com/article', title: 'Public update', snippet: 'The public briefing.' },
      { url: 'http://127.0.0.1/admin', title: 'Local', snippet: 'Do not include.' },
    ] });
    const progress = vi.fn();
    const result = await runCharacterActivity({ ...defaults, allowWeb: true, onProgress: progress });
    expect(chat.mock.calls[0]![0].tools?.map((tool) => tool.name)).toEqual(['websearch', 'webfetch']);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke).toHaveBeenCalledWith('search_web', expect.objectContaining({ query: 'spaceflight updates', maxResults: 3 }));
    const followUp = chat.mock.calls[1]![0];
    expect(followUp.messages.find((message) => message.role === 'tool')?.content).toContain('Public update');
    expect(followUp.messages.find((message) => message.role === 'tool')?.content).not.toContain('127.0.0.1');
    expect(followUp.maxTokens).toBeLessThanOrEqual(512 - 20);
    expect(result.sources).toEqual([{ url: 'https://example.com/article', title: 'Public update' }]);
    expect(result.usage?.totalTokens).toBe(330);
    expect(result.costUsd).toBeNull();
    expect(progress.mock.calls.map(([event]) => event)).toEqual([
      { kind: 'model', model: 'role-model' },
      { kind: 'web', step: { kind: 'search', target: 'spaceflight updates', status: 'succeeded', resultCount: 1 } },
      { kind: 'model', model: 'role-model' },
    ]);
  });

  it('keeps useful Chinese personality and the latest follow-up while completing a bounded lookup', async () => {
    const personality = '她做事耐心而严谨，喜欢核对多方证据，再用平实轻松的口吻记录可复核的判断。';
    const followUp = '先查两条可核验的新消息，再比较公布时间和原始公告来源。';
    chat.mockResolvedValueOnce(toolResponse('websearch', { query: '公开航天发射公告' }, 480));
    chat.mockResolvedValueOnce(response('{"status":"completed","summary":"核对了最新公开公告。"}', {
      input_tokens: 440, output_tokens: 30,
    }));
    vi.mocked(invoke).mockResolvedValue({ results: [{
      url: 'https://example.com/news', title: '公开发射公告', snippet: '发布了最新计划和起飞时间。',
    }] });
    const result = await runCharacterActivity({
      ...defaults,
      settings: { ...defaults.settings, lang: 'zh-CN' },
      character: { ...defaults.character, name: '小文', personality },
      objective: '',
      history: [{ summary: '上次核对了上周的发射窗口，保留了原始链接。', completedAt: 1, followUp }],
      allowWeb: true,
    });
    expect(chat).toHaveBeenCalledTimes(2);
    const firstContext = chat.mock.calls[0]![0].messages[1]?.content;
    const nextContext = chat.mock.calls[1]![0].messages[1]?.content;
    expect(firstContext).toContain('Language: zh-CN');
    expect(firstContext).toContain(personality);
    expect(firstContext).toContain(followUp);
    expect(nextContext).toContain(followUp);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.summary).toBe('核对了最新公开公告。');
  });

  it.each([
    ['bash', { command: 'echo fixture' }],
    ['webfetch', { url: 'https://example.com/a', save: true }],
    ['webfetch', { url: 'http://127.0.0.1/private' }],
  ])('does not dispatch %s outside native public-read boundaries', async (name, args) => {
    chat.mockResolvedValueOnce(toolResponse(name, args));
    chat.mockResolvedValueOnce(response('{"status":"resting","summary":"The tool was unavailable."}'));
    const result = await runCharacterActivity({ ...defaults, allowWeb: true });
    expect(invoke).not.toHaveBeenCalled();
    expect(result.usage).toBeNull();
  });

  it('refuses model or tool follow-up when the remaining run reservation is insufficient', async () => {
    await expect(runCharacterActivity({ ...defaults, maxInputTokens: 100 })).rejects.toThrow(/input exceeds/);
    expect(chat).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce(toolResponse('websearch', { query: 'do not dispatch' }, 2000));
    const result = await runCharacterActivity({ ...defaults, allowWeb: true, maxTotalTokens: 2560 });
    expect(result.status).toBe('resting');
    expect(chat).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('propagates cancellation while the provider is pending', async () => {
    const cancel = new AbortController();
    chat.mockReturnValue(new Promise(() => undefined));
    const task = runCharacterActivity({ ...defaults, signal: cancel.signal });
    cancel.abort();
    await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    expect(chat.mock.calls[0]?.[1]?.aborted).toBe(true);
  });
});
