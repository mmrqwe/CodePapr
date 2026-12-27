import { describe, expect, it, vi } from 'vitest';
import { ListModelsError } from '@codepapr/api';
import { getTranslation } from '../../utils/i18n';
import {
  DEFAULT_DEEPSEEK_BASE_URL,
  assertCanFetchProfileModels,
  filterModelCatalog,
  formatListModelsError,
  listModelsAuthForProfile,
  listModelsForProfile,
  profileModelsCacheKey,
  resolveProfileModelsBaseURL,
} from './listProfileModels';
import type { ModelProfile } from '../../store/agentStore';

function profile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'p1',
    name: 'test',
    apiMode: 'custom',
    apiFormat: 'openai',
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-or',
    model: 'x',
    maxTokens: 4096,
    ...overrides,
  };
}

describe('resolveProfileModelsBaseURL', () => {
  it('uses DeepSeek official URL when the field is empty', () => {
    expect(resolveProfileModelsBaseURL({ apiMode: 'deepseek', baseURL: '' })).toBe(
      DEFAULT_DEEPSEEK_BASE_URL
    );
  });

  it('matches the chat endpoint for the official profile even when a custom URL was left in the draft', () => {
    expect(resolveProfileModelsBaseURL({ apiMode: 'deepseek', baseURL: 'https://old.test/v1' }))
      .toBe(DEFAULT_DEEPSEEK_BASE_URL);
  });

  it('uses local default when the field is empty', () => {
    expect(resolveProfileModelsBaseURL({ apiMode: 'local', baseURL: '  ' })).toBe(
      'http://127.0.0.1:8080/v1'
    );
  });

  it('requires a URL for custom endpoints', () => {
    expect(resolveProfileModelsBaseURL({ apiMode: 'custom', baseURL: '' })).toBeNull();
  });
});

describe('assertCanFetchProfileModels', () => {
  it('requires a key except for local', () => {
    expect(() => assertCanFetchProfileModels(profile({ apiKey: '' }))).toThrow('need-key');
    expect(() =>
      assertCanFetchProfileModels(profile({ apiMode: 'local', apiKey: '', baseURL: '' }))
    ).not.toThrow();
  });

  it('requires a URL for custom', () => {
    expect(() => assertCanFetchProfileModels(profile({ baseURL: '' }))).toThrow('need-url');
  });
});

describe('listModelsAuthForProfile / cache key', () => {
  it('uses Anthropic auth only for Claude custom', () => {
    expect(listModelsAuthForProfile({ apiMode: 'custom', apiFormat: 'claude' })).toBe('anthropic');
    expect(listModelsAuthForProfile({ apiMode: 'custom', apiFormat: 'openai' })).toBe('bearer');
    expect(listModelsAuthForProfile({ apiMode: 'deepseek', apiFormat: 'openai' })).toBe('bearer');
  });

  it('changes when URL, format, or key change', () => {
    const a = profileModelsCacheKey(profile());
    const b = profileModelsCacheKey(profile({ apiKey: 'sk-other' }));
    const c = profileModelsCacheKey(profile({ apiFormat: 'response' }));
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
  });

  it('separates profiles and tenants at one gateway, regardless of header order', () => {
    const first = profileModelsCacheKey(profile({ extraHeaders: { 'X-Group': 'a', 'X-Tenant': '1' } }));
    expect(profileModelsCacheKey(profile({ extraHeaders: { 'X-Tenant': '1', 'X-Group': 'a' } }))).toBe(first);
    expect(profileModelsCacheKey(profile({ extraHeaders: { 'X-Tenant': '2', 'X-Group': 'a' } }))).not.toBe(first);
    expect(profileModelsCacheKey(profile({ id: 'p2', extraHeaders: { 'X-Tenant': '1', 'X-Group': 'a' } }))).not.toBe(first);
    expect(profileModelsCacheKey(profile())).not.toBe(first);
  });
});

describe('listModelsForProfile', () => {
  it('sends only the active custom gateway headers and protects credentials', async () => {
    const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: ['model'] }));
    await listModelsForProfile(profile({
      baseURL: 'https://relay.test/v1/messages?tenant=alpha', apiFormat: 'claude',
      extraHeaders: { ' X-Tenant ': ' a ', Host: 'bad', Authorization: 'bad', 'X-API-KEY': 'bad' },
    }), { fetchFn });
    await listModelsForProfile(profile({ id: 'second', apiMode: 'deepseek', apiKey: 'next' }), { fetchFn });
    await listModelsForProfile(profile({
      id: 'third', apiMode: 'local', apiKey: '', baseURL: '', extraHeaders: { 'X-Route': 'local' },
    }), { fetchFn });
    expect(fetchFn.mock.calls.map(([url]) => url)).toEqual([
      'https://relay.test/v1/models?tenant=alpha', DEFAULT_DEEPSEEK_BASE_URL + '/models',
      'http://127.0.0.1:8080/v1/models',
    ]);
    expect(fetchFn.mock.calls.map(([, options]) => options?.headers)).toEqual([
      { Accept: 'application/json', 'x-api-key': 'sk-or', 'anthropic-version': '2023-06-01', 'X-Tenant': 'a' },
      { Accept: 'application/json', Authorization: 'Bearer next' },
      { Accept: 'application/json', 'X-Route': 'local' },
    ]);
  });

  it('GET /models with the resolved URL', async () => {
    const fetchFn = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'openrouter/auto' }] }), { status: 200 })
    );
    const ids = await listModelsForProfile(profile(), { fetchFn: fetchFn as unknown as typeof fetch });
    expect(ids).toEqual(['openrouter/auto']);
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://openrouter.ai/api/v1/models');
  });
});

describe('formatListModelsError', () => {
  const t = getTranslation('zh-CN');

  it('removes echoed profile credentials before truncating long provider details', () => {
    const current = profile({ apiKey: 'mock-key', extraHeaders: { 'X-Project': 'mock-header' } });
    const body = JSON.stringify({ error: { message: 'Rejected mock-key mock-header' } });
    const text = formatListModelsError(new ListModelsError('http', `HTTP 400: ${body}`, 400), t, current);
    expect(text).toContain('Rejected');
    expect(text).not.toContain('mock-key');
    expect(text).not.toContain('mock-header');
    const long = formatListModelsError(new Error('x'.repeat(296) + 'mock-key'), t, current);
    expect(long).not.toContain('mock');
  });

  it('maps known kinds to settings copy', () => {
    expect(formatListModelsError(new Error('need-key'), t)).toBe(t.fetchModelsNeedKey);
    expect(formatListModelsError(new ListModelsError('unauthorized', 'nope', 401), t)).toBe(
      t.fetchModelsUnauthorized
    );
    expect(formatListModelsError(new ListModelsError('not_found', 'missing', 404), t)).toBe(
      t.fetchModelsNotFound
    );
    expect(formatListModelsError(new DOMException('aborted', 'AbortError'), t)).toBe('');
  });

  it('unwraps HTTP-prefixed JSON bodies instead of dumping raw JSON', () => {
    const body =
      '{"type":"error","error":{"type":"CreditsError","message":"Insufficient balance."}}';
    const text = formatListModelsError(new ListModelsError('http', `HTTP 401: ${body}`, 401), t);
    expect(text).toContain('CreditsError: Insufficient balance.');
    expect(text).not.toContain('{"type"');
  });
});

describe('filterModelCatalog', () => {
  it('filters locally without changing order', () => {
    expect(filterModelCatalog(['gpt-4o', 'claude-3', 'gpt-4o-mini'], 'gpt')).toEqual([
      'gpt-4o',
      'gpt-4o-mini',
    ]);
  });
});
