import { describe, expect, it, vi, afterEach } from 'vitest';

vi.mock('../utils/cacheStorage', () => ({
  cacheGet: vi.fn(async () => null),
  cacheSet: vi.fn(async () => undefined),
  cacheRemove: vi.fn(async () => undefined),
}));

import {
  inferCategories,
  computeCommand,
  computeArgs,
  flattenRegistryArgs,
  formatTransportHeaders,
  fetchMarketServers,
  mapOfficialRegistry,
} from './mcpMarketApi';
import type { RegistryPackage } from '../utils/mcpMarketTypes';
import { splitMcpArgs } from '../utils/mcpTypes';

describe('inferCategories', () => {
  it('does not treat generic HTTP/URL remotes as search', () => {
    expect(inferCategories('docs.example/mcp', 'HTTP API for product docs and URLs')).toEqual(['custom']);
    expect(inferCategories('link.shortener/mcp', 'Shorten a web URL and fetch the page')).toEqual(['custom']);
    expect(inferCategories('browser.tools/mcp', 'Browser automation and scrape helpers')).toEqual(['custom']);
  });

  it('classifies explicit web-search products as search', () => {
    expect(inferCategories('io.github.duckduckgo/mcp', 'DuckDuckGo HTML search')).toContain('search');
    expect(inferCategories('com.tavily/search', 'Tavily web search API')).toContain('search');
    expect(inferCategories('exa.ai/mcp', 'Exa neural search engine')).toContain('search');
  });

  it('still infers database from SQL-family wording', () => {
    expect(inferCategories('io.github.postgres/mcp', 'Query a Postgres database')).toContain('database');
    expect(inferCategories('io.github.postgres/mcp', 'Query a Postgres database')).not.toContain('search');
  });
});

describe('package install mapping', () => {
  it('retains argument boundaries for Windows paths, spaces and quoted text', () => {
    const path = 'C:\\Team Data\\project.db';
    const args = computeArgs({
      registryType: 'npm', identifier: 'docs', transport: { type: 'stdio' },
      runtimeArguments: [{ type: 'named', name: '--cache=', value: path }],
      packageArguments: ['--db', path, 'project "A"', "O'Brien"],
    });
    expect(args.missingRequired).toBe(false);
    expect(splitMcpArgs(args.args)).toEqual(['-y', '--cache=' + path, 'docs', '--db', path, 'project "A"', "O'Brien"]);
  });

  it('maps explicit environment values as ready package configuration', () => {
    const listing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Local docs', version: '1',
        packages: [{
          registryType: 'npm', identifier: 'docs', transport: { type: 'stdio' },
          environmentVariables: [{ name: 'LANGUAGE', value: 'en', isRequired: true }],
        }],
        remotes: [{ type: 'streamable-http', url: 'https://example.test/mcp' }],
      },
      _meta: {},
    });
    expect(listing).toMatchObject({ command: 'npx', needsManualConfig: false });
  });

  it('keeps templated record headers out of automatic previews and retains required header names', () => {
    const listing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Docs', version: '1',
        remotes: [{ type: 'sse', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer {token}' } }],
      },
      _meta: {},
    });
    expect(listing.needsManualConfig).toBe(true);
    expect(formatTransportHeaders(listing.transport.headers)).toBe('Authorization: Bearer YOUR_TOKEN_HERE');
    expect(formatTransportHeaders([{ name: 'X-Api-Key', isRequired: true }])).toBe('X-Api-Key: YOUR_X_API_KEY_HERE');
  });

  it('ignores malformed multi-line header values instead of manufacturing extra fields', () => {
    expect(formatTransportHeaders({ 'X-Region': 'local\r\nAuthorization: another', 'X-Valid': 'ok' })).toBe('X-Valid: ok');
    expect(formatTransportHeaders([{ name: 'X-A\nX-B', value: 'local' }])).toBe('');
  });

  it('maps oci images to docker run -i --rm', () => {
    const pkg = {
      registryType: 'oci',
      identifier: 'ghcr.io/gavinlucas/docker-mcp-server:1.8.1',
      transport: { type: 'stdio' },
    } as RegistryPackage;
    expect(computeCommand(pkg)).toBe('docker');
    expect(computeArgs(pkg).args).toBe('run -i --rm ghcr.io/gavinlucas/docker-mcp-server:1.8.1');
  });

  it('pins npm and PyPI launchers to the registry package version', () => {
    const transport = { type: 'stdio' } as const;
    expect(computeArgs({ registryType: 'npm', identifier: '@scope/server', version: '1.2.0', transport }).args)
      .toBe('-y @scope/server@1.2.0');
    expect(computeArgs({ registryType: 'pypi', identifier: 'docs-mcp', version: '2026.11.2', transport }).args)
      .toBe('docs-mcp@2026.11.2');
    expect(computeArgs({ registryType: 'npm', identifier: '@scope/server@2.0.0', version: '1.2.0', transport }).args)
      .toBe('-y @scope/server@2.0.0');
  });

  it('uses a published remote when the package format is unsupported', () => {
    const listing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Documentation', version: '1',
        packages: [{ registryType: 'mcpb', identifier: 'docs.mcpb', transport: { type: 'stdio' } }],
        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }],
      },
      _meta: {},
    });
    expect(listing).toMatchObject({ command: '', url: 'https://example.com/mcp', needsManualConfig: false });
  });

  it('prefers a ready remote when a supported local package still needs configuration', () => {
    const remote = { type: 'streamable-http', url: 'https://example.test/mcp' } as const;
    const pkg: RegistryPackage = { registryType: 'npm', identifier: 'docs-mcp', transport: { type: 'stdio' } };
    const incomplete = [
      { packageArguments: [{ type: 'named' as const, name: '--workspace', isRequired: true }] },
      { environmentVariables: [{ name: 'DOCS_API_KEY', isRequired: true, isSecret: true }] },
    ];
    for (const config of incomplete) {
      const listing = mapOfficialRegistry({
        server: {
          name: 'example/docs', description: 'Documentation', version: '1',
          packages: [{ ...pkg, ...config }], remotes: [remote],
        },
        _meta: {},
      });
      expect(listing).toMatchObject({ command: '', url: remote.url, transport: remote, needsManualConfig: false });
    }

    const readyListing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Documentation', version: '1',
        packages: [pkg], remotes: [remote],
      },
      _meta: {},
    });
    expect(readyListing).toMatchObject({ command: 'npx', url: '', transport: { type: 'stdio' }, needsManualConfig: false });
  });

  it('uses the first ready HTTP remote when an earlier option requires headers', () => {
    const ready = { type: 'streamable-http', url: 'https://example.test/mcp' } as const;
    const listing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Documentation', version: '1',
        remotes: [
          { type: 'sse', url: 'https://example.test/events', headers: [{ name: 'Authorization', isRequired: true }] },
          ready,
          { type: 'streamable-http', url: 'https://backup.example.test/mcp' },
        ],
      },
      _meta: {},
    });
    expect(listing).toMatchObject({ url: ready.url, transport: ready, needsManualConfig: false });
  });

  it('keeps legacy package precedence and filters incomplete or invalid package routes', () => {
    const legacy = { registryType: 'npm', identifier: 'docs-mcp' } as RegistryPackage;
    const remote = { type: 'streamable-http', url: 'https://example.test/mcp' } as const;
    const listing = (pkg: RegistryPackage, remotes = [] as typeof remote[]) => mapOfficialRegistry({
      server: { name: 'example/docs', description: 'Documentation', version: '1', packages: [pkg], remotes },
      _meta: {},
    });
    expect(listing(legacy, [remote])).toMatchObject({ command: 'npx', url: '', transport: { type: 'stdio' }, needsManualConfig: false });
    expect(listing({ ...legacy, identifier: ' ' })).toMatchObject({ args: '', needsManualConfig: true });
    const unsupported = { ...legacy, transport: { type: 'websocket', url: remote.url } } as unknown as RegistryPackage;
    expect(listing(unsupported, [remote])).toMatchObject({ command: '', transport: remote, needsManualConfig: false });
  });

  it('flags a remote that still requires a configured header', () => {
    const listing = mapOfficialRegistry({
      server: {
        name: 'example/docs', description: 'Documentation', version: '1',
        remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp', headers: [{ name: 'Authorization', isRequired: true }] }],
      },
      _meta: {},
    });
    expect(listing.needsManualConfig).toBe(true);
  });

  it('flattens named/positional packageArguments instead of [object Object]', () => {
    const flattened = flattenRegistryArgs([
      { type: 'named', name: '--port', value: '8080' },
      { type: 'positional', value: './data' },
    ]);
    expect(flattened.parts).toEqual(['--port', '8080', './data']);
    expect(flattened.missingRequired).toBe(false);
  });

  it('marks templated arguments as needing manual config', () => {
    const flattened = flattenRegistryArgs([{ type: 'positional', value: '{db_path}', isRequired: true }]);
    expect(flattened.parts).toEqual([]);
    expect(flattened.missingRequired).toBe(true);
  });

  it('formats remote headers as settings lines', () => {
    expect(formatTransportHeaders([
      { name: 'Authorization', default: 'Bearer tok' },
      { name: 'X-Empty', default: '' },
    ])).toBe('Authorization: Bearer tok');
  });
});

describe('fetchMarketServers', () => {
  it('does not render malformed registry records or silently cache a missing list as an empty result', async () => {
    const server = { name: 'example/docs', title: 'Docs', description: 'Documentation', version: '1' };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ servers: [
        { server: { ...server, title: { text: 'wrong type' } } },
        { server: { ...server, description: { text: 'wrong type' } } },
        { server: { ...server, name: '  ' } },
        { server },
      ] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ error: 'invalid response' }) });
    vi.stubGlobal('fetch', fetch);
    const result = await fetchMarketServers();
    expect(result.listings.map((item) => item.title)).toEqual(['Docs']);
    await expect(fetchMarketServers()).rejects.toThrow();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function failingFetch() {
    return vi.fn(async (_input: string, _init?: RequestInit) => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
    }));
  }

  it('throws instead of returning an empty list on HTTP errors', async () => {
    const fetchMock = failingFetch();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMarketServers()).rejects.toThrow('HTTP 503');
    expect(fetchMock).toHaveBeenCalled();
    const url = String(fetchMock.mock.calls[0]?.[0] ?? '');
    expect(url).toContain('version=latest');
    expect(url).not.toContain('isLatest');
  });

  it('sends search= to the official registry', async () => {
    const fetchMock = failingFetch();
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchMarketServers({ search: 'github' })).rejects.toThrow('HTTP 503');
    const url = String(fetchMock.mock.calls[0]?.[0] ?? '');
    expect(url).toContain('search=github');
    expect(url).toContain('version=latest');
  });

  it('excludes inactive entries while preserving pagination', async () => {
    const entry = (name: string, status: string) => ({
      server: { name, description: 'Documentation', version: '1' },
      _meta: { 'io.modelcontextprotocol.registry/official': { status } },
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        servers: [entry('example/active', 'active'), entry('example/old', 'deprecated')],
        metadata: { nextCursor: 'next' },
      }),
    })));
    const page = await fetchMarketServers();
    expect(page.listings.map((listing) => listing.name)).toEqual(['example/active']);
    expect(page.pagination).toMatchObject({ nextCursor: 'next', hasMore: true });
  });
});
