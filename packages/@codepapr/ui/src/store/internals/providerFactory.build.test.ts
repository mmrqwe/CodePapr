import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODEPAPR_OPENCODE_USER_AGENT } from '@codepapr/api';
import { buildFastProviderInstance, buildProviderForProfile, buildProviderInstance } from './providerFactory';
import { normalizeSettings } from './settingsNormalizer';
import { resolveFastProviderRoute, toWorkerAgentSettings } from './workerSettings';
import type { ModelProfile } from './types';

function responsesFetchMock() {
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

const chat = {
  model: 'muse',
  messages: [{ id: '1', role: 'user' as const, content: 'hi', timestamp: 1 }],
};

describe('providerFactory: OpenCode Go wiring', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['local', 'custom'] as const)('isolates the %s turn fetch and preserves the default transport and profile', async apiMode => {
    const answer = () => new Response(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
    }), { headers: { 'content-type': 'application/json' } });
    const ordinary = vi.fn<typeof globalThis.fetch>(async () => answer());
    const owned = vi.fn<typeof globalThis.fetch>(async () => answer());
    vi.stubGlobal('fetch', ordinary);
    const route = {
      apiMode, apiFormat: 'openai' as const, apiKey: 'fixture', baseURL: 'https://test.invalid/v1/',
      extraHeaders: { 'X-Fixture': 'turn' }, streamIdleTimeoutMs: 15_000,
    };
    await buildProviderInstance({ ...route, fetchFn: owned }, 'owned').chat(chat);
    await buildProviderInstance(route, 'ordinary').chat(chat);
    for (const fetch of [owned, ordinary]) {
      expect(fetch).toHaveBeenCalledOnce();
      const [url, init] = fetch.mock.calls[0];
      expect(url).toBe('https://test.invalid/v1/chat/completions');
      expect(new Headers(init?.headers).get('X-Fixture')).toBe('turn');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each(['same gateway', 'different gateway', 'no fast headers', 'changed endpoint'])(
    'sends only the selected fast profile headers on the main and worker routes (%s)',
    async variant => {
      const fetchMock = responsesFetchMock();
      vi.stubGlobal('fetch', fetchMock);
      const primary: ModelProfile = {
        id: 'main', name: 'Main', model: 'primary', apiMode: 'custom', apiFormat: 'response',
        baseURL: 'https://primary.example.test/v1', apiKey: 'main-fixture', maxTokens: 1000,
        extraHeaders: { 'X-Main-Only': 'primary' },
      };
      const fast: ModelProfile = {
        ...primary, id: 'fast', name: 'Fast', model: 'fast', apiKey: 'fast-fixture',
        baseURL: variant === 'different gateway' ? 'https://fast.example.test/v1/' : primary.baseURL,
        extraHeaders: variant === 'no fast headers' ? undefined
          : { 'X-Fast-Only': 'fast-only-fixture', Authorization: 'ignore-me' },
      };
      const settings = normalizeSettings({
        modelProfiles: [primary, fast], primaryProfileId: primary.id, fastProfileId: fast.id,
      });
      // Only modelProfiles holds the persisted fast headers. No second plaintext settings field.
      expect(JSON.stringify(settings).split('fast-only-fixture').length - 1).toBe(fast.extraHeaders ? 1 : 0);
      if (variant === 'changed endpoint') settings.fastBaseURL = 'https://override.example.test/v1';
      const worker = JSON.parse(JSON.stringify(toWorkerAgentSettings(settings)));
      const expected = variant === 'no fast headers' || variant === 'changed endpoint'
        ? undefined : { 'X-Fast-Only': 'fast-only-fixture' };
      expect(resolveFastProviderRoute(worker).extraHeaders).toEqual(expected);
      await buildFastProviderInstance(settings).chat({ ...chat, model: 'fast' });
      await buildFastProviderInstance(worker).chat({ ...chat, model: 'fast' });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [url, options] of fetchMock.mock.calls) {
        expect(url).toBe(settings.fastBaseURL.replace(/\/+$/, '') + '/responses');
        const headers = new Headers(options.headers);
        expect(headers.get('authorization')).toBe('Bearer fast-fixture');
        expect(headers.get('X-Main-Only')).toBeNull();
        expect(headers.get('X-Fast-Only')).toBe(expected ? 'fast-only-fixture' : null);
      }
    },
  );

  it('passes conversation sessionId and extraHeaders into the built provider', async () => {
    const fetchMock = responsesFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const provider = buildProviderInstance(
      {
        apiMode: 'custom',
        apiFormat: 'response',
        apiKey: 'sk-test',
        baseURL: 'https://opencode.ai/zen/go/v1',
        extraHeaders: { 'X-Tenant-Id': 'acme' },
      },
      'conv-42'
    );
    await provider!.chat(chat);

    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers['x-opencode-session']).toBe('conv-42');
    expect(init.headers['User-Agent']).toBe(CODEPAPR_OPENCODE_USER_AGENT);
    expect(init.headers['X-Tenant-Id']).toBe('acme');
  });

  it('omits sessionId from headers on non-opencode gateways', async () => {
    const fetchMock = responsesFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const provider = buildProviderInstance(
      {
        apiMode: 'custom',
        apiFormat: 'response',
        apiKey: 'sk-test',
        baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
      },
      'conv-42'
    );
    await provider!.chat(chat);

    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers['x-opencode-session']).toBeUndefined();
  });

  it('carries profile headers and request body overrides through buildProviderForProfile', async () => {
    const fetchMock = responsesFetchMock();
    vi.stubGlobal('fetch', fetchMock);
    const profile: ModelProfile = {
      id: 'p1',
      name: 'p1',
      apiMode: 'custom',
      apiFormat: 'response',
      baseURL: 'https://opencode.ai/zen/go/v1',
      apiKey: 'sk-test',
      model: 'muse',
      maxTokens: 1000,
      extraHeaders: { 'X-Trace': 'on' },
      requestBodyOverrides: {
        max_output_tokens: 4096,
        prompt_cache_key: null,
        text: { verbosity: 'low' },
      },
    };
    const provider = buildProviderForProfile(profile, 30000, 'conv-7');
    await provider!.chat(chat);

    const init = fetchMock.mock.calls[0][1] as { headers: Record<string, string>; body: string };
    expect(init.headers['x-opencode-session']).toBe('conv-7');
    expect(init.headers['X-Trace']).toBe('on');
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ max_output_tokens: 4096, text: { verbosity: 'low' } });
    expect(body).not.toHaveProperty('prompt_cache_key');
  });

  it('deepseek apiMode 构建 DeepSeekProvider（导师档不再落到 OpenAI 默认端点）', () => {
    const provider = buildProviderInstance({
      apiMode: 'deepseek',
      apiFormat: 'openai',
      apiKey: 'sk-deepseek',
      baseURL: '',
    });
    expect(provider?.name).toBe('deepseek');
  });

  it('local apiMode 构建 LocalProvider', () => {
    const provider = buildProviderInstance({
      apiMode: 'local',
      apiFormat: 'openai',
      apiKey: '',
      baseURL: '',
    });
    expect(provider?.name).toBe('local');
  });
});
