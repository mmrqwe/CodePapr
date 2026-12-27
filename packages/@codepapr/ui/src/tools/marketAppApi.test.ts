import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchMarketAppListings,
  fetchMarketAppRegistry,
  OFFICIAL_APPS_REGISTRY_URL,
} from './marketAppApi';

describe('marketAppApi', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches registry and returns apps listing', async () => {
    const mockRegistry = {
      version: '1.0',
      name: 'Test Market',
      description: 'Desc',
      repository: 'https://github.com/mmrqwe/codepapr-apps',
      updatedAt: '2026-08-30T00:00:00Z',
      apps: [
        {
          id: 'weather-hud',
          name: 'Weather HUD',
          title: '天气小组件',
          version: '0.1.1',
          description: '悬浮天气插件',
          kind: 'plugin',
          tags: ['tools', 'weather'],
          directory: 'apps/weather-hud',
          entry: 'index.html',
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        expect(url).toBe(OFFICIAL_APPS_REGISTRY_URL);
        return {
          ok: true,
          status: 200,
          json: async () => mockRegistry,
        };
      })
    );

    const registry = await fetchMarketAppRegistry({ forceRefresh: true });
    expect(registry.version).toBe('1.0');
    expect(registry.apps.length).toBe(1);

    const apps = await fetchMarketAppListings({ forceRefresh: true });
    expect(apps[0].id).toBe('weather-hud');
    expect(apps[0].kind).toBe('plugin');
  });

  it('D-3 脏条目过滤不炸列表；可选字段归一（tags/kind）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = {
      version: '1.0',
      name: 'X',
      description: '',
      repository: '',
      updatedAt: '',
      apps: [
        null,
        'not-an-object',
        { id: 'no-dir', version: '1.0.0', tags: [] },
        { id: 'no-version', directory: 'apps/x', tags: [] },
        { id: 'bad-kind', version: '1.0.0', directory: 'apps/k', kind: 'widget', tags: [] },
        { id: 'bad-tags', version: '1.0.0', directory: 'apps/t', tags: 'tools' },
        { id: 'bad-sha', version: '1.0.0', directory: 'apps/s', sha256: ['a'] },
        { id: 'plain-app', version: '1.0.0', directory: 'apps/p' },
        { id: 'ok', version: '2.0.0', directory: 'apps/o', tags: ['fun'] },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, json: async () => registry })),
    );

    const apps = await fetchMarketAppListings({ forceRefresh: true });
    expect(apps.map((a) => a.id)).toEqual(['plain-app', 'ok']);
    expect(apps[0].tags).toEqual([]);
    expect(apps[0].kind).toBe('app');
    expect(apps[1].tags).toEqual(['fun']);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
  it('normalizes optional labels and rejects invalid permission and duplicate records before rendering', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const plain = { id: 'minimal', directory: 'apps/m', version: '1.0' };
    const apps = [
      plain,
      { ...plain, version: '2.0' },
      { ...plain, id: 'unsafe-permissions', permissions: { network: 'false' } },
      { ...plain, id: 'unknown-access', permissions: { local: 'other' } },
      { ...plain, id: 'broken-entry', entry: 23 },
      { ...plain, id: 'malformed', title: { text: 'Title' }, icon: {}, description: [],
        name: 'Name', tags: ['Tools', '  ', ' Tools '], surface: { width: -1, position: {} } },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ apps })));
    const listings = await fetchMarketAppListings({ forceRefresh: true });
    expect(listings.map((item) => item.id)).toEqual(['minimal', 'malformed']);
    expect(listings[0]).toMatchObject({ name: 'minimal', title: 'minimal', description: '', version: '1.0' });
    expect(listings[1]).toMatchObject({ title: 'Name', description: '', tags: ['Tools'] });
    expect(listings[1].icon).toBeUndefined();
    expect(listings[1].surface?.width).toBeUndefined();
    expect(listings[1].surface?.position).toBeUndefined();
  });

  it('does not consider a malformed registry a valid empty response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'unavailable' })));
    await expect(fetchMarketAppListings({ forceRefresh: true })).rejects.toThrow(/registry/i);
  });

  it('validates complete disk paths including literal hash characters', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const plain = { id: 'charts', directory: '#图 表', version: '1.0', entry: '#首页.html' };
    const apps = [plain, { ...plain, id: 'bad', directory: 'apps/#/../other', entry: 'index.html' }];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ apps })));
    const listings = await fetchMarketAppListings({ forceRefresh: true });
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatchObject(plain);
  });
});
