import { ToolRegistry } from '@codepapr/core';
import type { IToolDefinition } from '@codepapr/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMcpConfirmStore, cancelPendingMcpConfirms } from '../store/mcpConfirmStore';
import {
  clearMcpToolDefinitionCache,
  disposeMcpConfirmListener,
  disconnectMcpServer,
  initMcpConfirmListener,
  loadMcpToolDefinitions,
  registerMcpTools,
  setMcpConfirmHandler,
  type McpConfirmRequest,
} from '../tools/mcpTools';
import {
  createDefaultMcpSettings,
  normalizeMcpSettings,
  buildMcpToolName,
  type McpServerConfig,
  type McpSettings,
} from '../utils/mcpTypes';

type PartialTestServer = Partial<McpServerConfig>;

interface PartialTestSettings {
  enabled?: boolean;
  exposeTools?: boolean;
  resultMaxBytes?: number;
  servers?: PartialTestServer[];
}

function norm(input: PartialTestSettings): McpSettings {
  return normalizeMcpSettings(input as Partial<McpSettings>);
}

let storedCache: Record<string, string> = {};

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

const { listenMock } = vi.hoisted(() => ({
  listenMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
}));

vi.mock('../utils/cacheStorage', () => ({
  cacheGet: vi.fn(async (key: string) => {
    const raw = storedCache[key];
    return raw ? JSON.parse(raw) : null;
  }),
  cacheSet: vi.fn(async (key: string, data: unknown, _ttlMs?: number) => {
    storedCache[key] = JSON.stringify(data);
  }),
  cacheRemove: vi.fn(async (key: string) => {
    delete storedCache[key];
  }),
}));

const SAMPLE_TOOLS_RESULT = {
  tools: [
    {
      serverId: 'search',
      serverName: 'Search MCP',
      toolName: 'duckduckgo_search',
      displayName: 'mcp__search__duckduckgo_search',
      description: 'Searches the web via DuckDuckGo',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Search query' } },
        required: ['query'],
      },
    },
  ],
  errors: [],
};

const SAMPLE_CALL_RESULT = {
  serverId: 'search',
  toolName: 'duckduckgo_search',
  result: { results: [{ title: 'Example', url: 'https://example.com', snippet: '...' }] },
};

const ENABLED_SETTINGS = norm({
  enabled: true,
  exposeTools: true,
  servers: [{ id: 'search', enabled: true, category: 'search' }],
});

beforeEach(async () => {
  invokeMock.mockReset();
  listenMock.mockReset();
  storedCache = {};
  await clearMcpToolDefinitionCache();
});

describe('initMcpConfirmListener', () => {
  afterEach(() => {
    disposeMcpConfirmListener();
    setMcpConfirmHandler(null);
    cancelPendingMcpConfirms();
    vi.useRealTimers();
  });

  it('registers one listener per event including host cancellations', async () => {
    listenMock.mockImplementation(async () => () => undefined);
    await initMcpConfirmListener();
    await initMcpConfirmListener();

    expect(listenMock.mock.calls.map(([name]) => name)).toEqual(['mcp-confirm-cancel', 'mcp-confirm-request']);
  });

  it('removes a listener whose registration finishes after disposal', async () => {
    const unlisten = vi.fn();
    const cancel = vi.fn();
    listenMock.mockResolvedValueOnce(cancel).mockResolvedValueOnce(unlisten);
    const pending = initMcpConfirmListener();
    disposeMcpConfirmListener();
    await pending;
    expect(unlisten).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('shares one in-flight registration when init races (StrictMode double-mount)', async () => {
    let resolveListen: ((unlisten: () => void) => void) | undefined;
    listenMock.mockResolvedValue(() => undefined).mockImplementationOnce(async () => {
      return await new Promise<() => void>((resolve) => {
        resolveListen = resolve;
      });
    });

    const first = initMcpConfirmListener();
    disposeMcpConfirmListener();
    const second = initMcpConfirmListener();
    await Promise.resolve();

    expect(listenMock).toHaveBeenCalledTimes(1);

    const unlisten = vi.fn();
    resolveListen!(unlisten);
    await first;
    await second;

    expect(listenMock).toHaveBeenCalledTimes(2);
    disposeMcpConfirmListener();
    expect(unlisten).toHaveBeenCalledOnce();
  });

  async function queueFixture() {
    const { requestConfirm, respondToConfirm } = useMcpConfirmStore.getState();
    listenMock.mockResolvedValue(() => undefined);
    setMcpConfirmHandler(requestConfirm);
    await initMcpConfirmListener();
    const listener = (name: string) => {
      const callback = listenMock.mock.calls.find(call => call[0] === name)?.[1];
      if (!callback) throw new Error('Missing listener ' + name);
      return callback;
    };
    const add = listener('mcp-confirm-request');
    const cancel = listener('mcp-confirm-cancel');
    return {
      add: (requestId: string) => add({ payload: { requestId, serverId: 'srv', serverName: 'Docs', toolName: 'write', arguments: {} } }),
      cancel: (requestId: string) => cancel({ payload: { requestId } }),
      current: () => useMcpConfirmStore.getState().pendingConfirm?.requestId,
      respondToConfirm,
    };
  }

  it('cancels the exact active or queued dialog and never answers a withdrawn request', async () => {
    vi.useFakeTimers();
    const { add, cancel, current, respondToConfirm } = await queueFixture();
    const pending = [add('first'), add('second'), add('third')];
    cancel('second');
    expect(current()).toBe('first');
    cancel('first');
    expect(current()).toBe('third');
    cancel('first');
    respondToConfirm(true, 'first');
    expect(current()).toBe('third');
    respondToConfirm(true, 'third');
    await Promise.all(pending);
    expect(invokeMock.mock.calls).toEqual([['mcp_confirm_response', { requestId: 'third', approved: true }]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores cancellation after a response, duplicate events, and a withdrawn stale approval', async () => {
    const { add, cancel, current, respondToConfirm } = await queueFixture();
    const pending = [add('a'), add('a')];
    respondToConfirm(true, 'a');
    cancel('a');
    await Promise.all(pending);
    expect(invokeMock).not.toHaveBeenCalled();
    expect(current()).toBeUndefined();
    const second = add('b');
    respondToConfirm(false, 'b');
    await second;
    cancel('b');
    expect(invokeMock.mock.calls).toEqual([['mcp_confirm_response', { requestId: 'b', approved: false }]]);
  });

  it('expires the UI on legacy hosts and ignores callbacks from an earlier mount', async () => {
    vi.useFakeTimers();
    const { add, current } = await queueFixture();
    const expired = add('expire');
    await vi.advanceTimersByTimeAsync(120_000);
    await expired;
    expect(current()).toBeUndefined();
    const obsolete = add('old');
    disposeMcpConfirmListener();
    await initMcpConfirmListener();
    await add('stale');
    await obsolete;
    expect(current()).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('swallows a late reply rejection when the backend already timed out', async () => {
    let handler: ((event: { payload: McpConfirmRequest }) => void) | undefined;
    listenMock.mockImplementation(async (_event: string, cb: typeof handler) => {
      handler = cb;
      return () => undefined;
    });
    await initMcpConfirmListener();
    setMcpConfirmHandler(async () => true);
    invokeMock.mockRejectedValueOnce(new Error('No pending confirmation with id: mcp_srv_5'));

    await expect(
      handler!({
        payload: {
          requestId: 'mcp_srv_5',
          serverId: 'srv',
          serverName: 'Filesystem MCP',
          toolName: 'write_file',
          arguments: {},
        },
      }),
    ).resolves.toBeUndefined();

    expect(invokeMock).toHaveBeenCalledWith('mcp_confirm_response', {
      requestId: 'mcp_srv_5',
      approved: true,
    });
  });

  it('replies approved=true to the backend when the handler approves', async () => {
    let handler: ((event: { payload: McpConfirmRequest }) => void) | undefined;
    listenMock.mockImplementation(async (_event: string, cb: typeof handler) => {
      handler = cb;
      return () => undefined;
    });
    await initMcpConfirmListener();
    setMcpConfirmHandler(async () => true);

    await handler!({
      payload: {
        requestId: 'mcp_srv_1',
        serverId: 'srv',
        serverName: 'Filesystem MCP',
        toolName: 'write_file',
        arguments: { path: '/tmp/x.txt' },
      },
    });

    expect(invokeMock).toHaveBeenCalledWith('mcp_confirm_response', {
      requestId: 'mcp_srv_1',
      approved: true,
    });
  });

  it('replies approved=false when the handler denies', async () => {
    let handler: ((event: { payload: McpConfirmRequest }) => void) | undefined;
    listenMock.mockImplementation(async (_event: string, cb: typeof handler) => {
      handler = cb;
      return () => undefined;
    });
    await initMcpConfirmListener();
    setMcpConfirmHandler(async () => false);

    await handler!({
      payload: {
        requestId: 'mcp_srv_2',
        serverId: 'srv',
        serverName: 'Filesystem MCP',
        toolName: 'delete_file',
        arguments: { path: '/tmp/x.txt' },
      },
    });

    expect(invokeMock).toHaveBeenCalledWith('mcp_confirm_response', {
      requestId: 'mcp_srv_2',
      approved: false,
    });
  });

  it('replies approved=false when no handler is set (fail closed)', async () => {
    let handler: ((event: { payload: McpConfirmRequest }) => void) | undefined;
    listenMock.mockImplementation(async (_event: string, cb: typeof handler) => {
      handler = cb;
      return () => undefined;
    });
    await initMcpConfirmListener();

    await handler!({
      payload: {
        requestId: 'mcp_srv_3',
        serverId: 'srv',
        serverName: 'Filesystem MCP',
        toolName: 'write_file',
        arguments: {},
      },
    });

    expect(invokeMock).toHaveBeenCalledWith('mcp_confirm_response', {
      requestId: 'mcp_srv_3',
      approved: false,
    });
  });

  it('replies approved=false when the handler throws', async () => {
    let handler: ((event: { payload: McpConfirmRequest }) => void) | undefined;
    listenMock.mockImplementation(async (_event: string, cb: typeof handler) => {
      handler = cb;
      return () => undefined;
    });
    await initMcpConfirmListener();
    setMcpConfirmHandler(async () => {
      throw new Error('dialog crashed');
    });

    await handler!({
      payload: {
        requestId: 'mcp_srv_4',
        serverId: 'srv',
        serverName: 'Filesystem MCP',
        toolName: 'write_file',
        arguments: {},
      },
    });

    expect(invokeMock).toHaveBeenCalledWith('mcp_confirm_response', {
      requestId: 'mcp_srv_4',
      approved: false,
    });
  });
});

describe('loadMcpToolDefinitions', () => {
  it('sends configured credentials to the host without copying them into the tool cache', async () => {
    const settings = norm({
      enabled: true, exposeTools: true, servers: [{
        id: 'search', enabled: true, env: 'KEY=fixture-env', headers: 'Authorization: Bearer fixture-header',
        url: 'https://example.test/mcp?name=fixture-url', args: '--config fixture-args',
      }],
    });
    invokeMock.mockResolvedValue(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(settings);
    const host = invokeMock.mock.calls[0][1].settings.servers.find((server: { id: string }) => server.id === 'search');
    expect(host.env.KEY).toBe('fixture-env');
    expect(host.headers.Authorization).toBe('Bearer fixture-header');
    expect(JSON.stringify(storedCache)).not.toContain('fixture-');
    settings.servers.find(server => server.id === 'search')!.headers = 'Authorization: Bearer updated';
    await loadMcpToolDefinitions(settings);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'mcp_list_tools')).toHaveLength(2);
  });

  it('removes legacy plaintext cache entries even when discovery then fails', async () => {
    const key = 'codepapr.mcp.toolCache.v1';
    storedCache[key] = JSON.stringify({
      cacheKey: JSON.stringify([{ headers: 'fixture-old' }]), ...SAMPLE_TOOLS_RESULT, expiresAt: Date.now() + 60_000,
    });
    invokeMock.mockRejectedValueOnce(new Error('offline'));
    await expect(loadMcpToolDefinitions(ENABLED_SETTINGS)).rejects.toThrow('offline');
    expect(storedCache[key]).toBeUndefined();
  });

  it('re-discovers a disconnected server instead of keeping an empty cache for 24 hours', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT).mockResolvedValueOnce(1).mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(ENABLED_SETTINGS);
    await disconnectMcpServer(ENABLED_SETTINGS, 'search');
    const refreshed = await loadMcpToolDefinitions(ENABLED_SETTINGS);
    expect(refreshed.definitions).toHaveLength(1);
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).toEqual(['mcp_list_tools', 'mcp_disconnect_server', 'mcp_list_tools']);
  });

  it('keeps the last complete tool list on a failed refresh without persisting error text', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT).mockResolvedValueOnce({
      tools: [], errors: [{ serverId: 'search', message: 'fixture-private' }],
    });
    await loadMcpToolDefinitions(ENABLED_SETTINGS);
    const failed = await loadMcpToolDefinitions(ENABLED_SETTINGS, { refresh: true });
    expect(failed.errors[0]?.message).toBe('fixture-private');
    expect(JSON.stringify(storedCache)).not.toContain('fixture-private');
    expect((await loadMcpToolDefinitions(ENABLED_SETTINGS)).definitions).toHaveLength(1);
  });

  it('returns empty arrays when MCP is disabled', async () => {
    const disabled = createDefaultMcpSettings();
    const result = await loadMcpToolDefinitions(disabled);
    expect(result.definitions).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('fetches tools from the backend and returns IToolDefinitions', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    const result = await loadMcpToolDefinitions(ENABLED_SETTINGS);
    expect(result.definitions).toHaveLength(1);
    expect(result.definitions[0].name).toBe('mcp__search__duckduckgo_search');
    expect(result.errors).toEqual([]);
    expect(invokeMock).toHaveBeenCalledWith(
      'mcp_list_tools',
      expect.objectContaining({ refresh: false }),
    );
  });

  it('caches tools and returns cached data on the next call', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(ENABLED_SETTINGS);

    invokeMock.mockClear();
    const cached = await loadMcpToolDefinitions(ENABLED_SETTINGS);
    expect(cached.definitions).toHaveLength(1);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith(
      'mcp_update_settings',
      expect.objectContaining({
        settings: expect.objectContaining({ enabled: true, exposeTools: true }),
      }),
    );
    expect(invokeMock.mock.calls.some(([command]) => command === 'mcp_list_tools')).toBe(false);
  });

  it('skips cache when refresh is true', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(ENABLED_SETTINGS);

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce({ ...SAMPLE_TOOLS_RESULT, tools: [] });
    const refreshed = await loadMcpToolDefinitions(ENABLED_SETTINGS, { refresh: true });
    expect(refreshed.definitions).toEqual([]);
    expect(invokeMock).toHaveBeenCalled();
  });
});

describe('registerMcpTools', () => {
  it('does nothing when MCP is disabled', () => {
    const registry = new ToolRegistry();
    const definitions: IToolDefinition[] = [
      {
        name: 'mcp__search__duckduckgo_search',
        description: 'test',
        parameters: { type: 'object', properties: {} },
      },
    ];
    registerMcpTools(registry, createDefaultMcpSettings(), definitions);
    expect(registry.getAll()).toHaveLength(0);
  });

  it('registers tools and executes them through the backend', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_CALL_RESULT);

    const definitions: IToolDefinition[] = [
      {
        name: 'mcp__search__duckduckgo_search',
        description: 'MCP search',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    ];

    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, definitions, [{
      serverId: 'search',
      toolName: 'duckduckgo_search',
      displayName: 'mcp__search__duckduckgo_search',
    }]);
    registry.freeze();

    const allTools = registry.getAll();
    expect(allTools).toHaveLength(1);
    expect(allTools[0].name).toBe('mcp__search__duckduckgo_search');

    const result = await registry.execute('mcp__search__duckduckgo_search', { query: 'hello' });
    expect(result).toEqual(SAMPLE_CALL_RESULT);
    expect(invokeMock).toHaveBeenCalledWith(
      'mcp_call_tool',
      expect.objectContaining({
        serverId: 'search',
        toolName: 'duckduckgo_search',
        arguments: { query: 'hello' },
        settings: expect.objectContaining({
          enabled: true,
          exposeTools: true,
        }),
      }),
    );
  });

  it('passes settings on call_tool after a tool-definition cache hit', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    const first = await loadMcpToolDefinitions(ENABLED_SETTINGS);

    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    const cached = await loadMcpToolDefinitions(ENABLED_SETTINGS);
    expect(cached.definitions).toHaveLength(1);
    expect(invokeMock.mock.calls.some(([command]) => command === 'mcp_list_tools')).toBe(false);

    invokeMock.mockReset();
    invokeMock.mockResolvedValueOnce(SAMPLE_CALL_RESULT);
    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, cached.definitions, first.toolMappings);
    registry.freeze();

    await registry.execute('mcp__search__duckduckgo_search', { query: 'hello' });
    expect(invokeMock).toHaveBeenCalledWith(
      'mcp_call_tool',
      expect.objectContaining({
        serverId: 'search',
        toolName: 'duckduckgo_search',
        settings: expect.objectContaining({ enabled: true }),
      }),
    );
  });

  it('does not invoke a cancelled tool after async mapping and validation', async () => {
    const name = 'mcp__search__find';
    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, [
      { name, description: 'test', parameters: { type: 'object', properties: {} } },
    ], [{ serverId: 'search', toolName: 'find', displayName: name }]);
    invokeMock.mockResolvedValueOnce(SAMPLE_CALL_RESULT);
    const controller = new AbortController();
    const pending = registry.execute(name, {}, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(invokeMock).not.toHaveBeenCalledWith('mcp_call_tool', expect.anything());
  });

  it('extracts images from MCP tool result content', async () => {
    invokeMock.mockResolvedValueOnce({
      serverId: 'image_server',
      toolName: 'generate_image',
      result: {
        content: [
          { type: 'text', text: 'Generated image:' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' },
        ],
        isError: false,
      },
    });

    const definitions: IToolDefinition[] = [
      {
        name: 'mcp__image_server__generate_image',
        description: 'Generate image',
        parameters: { type: 'object', properties: {} },
      },
    ];

    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, definitions, [{
      serverId: 'image_server',
      toolName: 'generate_image',
      displayName: 'mcp__image_server__generate_image',
    }]);
    registry.freeze();

    const result = (await registry.execute('mcp__image_server__generate_image', {})) as {
      serverId: string;
      toolName: string;
      __images?: Array<{ mediaType: string; data: string }>;
    };

    expect(result.serverId).toBe('image_server');
    expect(result).toMatchObject({
      result: {
        content: [{ type: 'text', text: 'Generated image:' }, { type: 'image', mimeType: 'image/png' }],
        isError: false,
      },
    });
    expect(result).not.toHaveProperty('result.content.1.data');
    expect(result.__images).toEqual([
      { mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUg==' },
    ]);
  });

  it('throws when the MCP tool name is invalid', async () => {
    const definitions: IToolDefinition[] = [
      {
        name: 'not_a_mcp_tool',
        description: 'bad',
        parameters: { type: 'object', properties: {} },
      },
    ];

    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, definitions);
    await expect(
      registry.execute('not_a_mcp_tool', {}),
    ).rejects.toThrow('Invalid MCP tool name');
  });

  it('does not send a sanitized hashed name when the original mapping is missing', async () => {
    const displayName = buildMcpToolName('github', 'create.issue');
    const definitions: IToolDefinition[] = [
      {
        name: displayName,
        description: 'create issue',
        parameters: { type: 'object', properties: {} },
      },
    ];
    const registry = new ToolRegistry();
    registerMcpTools(registry, ENABLED_SETTINGS, definitions);
    await expect(registry.execute(displayName, {})).rejects.toThrow('mapping missing');
    expect(invokeMock).not.toHaveBeenCalledWith(
      'mcp_call_tool',
      expect.anything(),
    );
  });
});

describe('clearMcpToolDefinitionCache', () => {
  it('removes in-memory and persisted cache', async () => {
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(ENABLED_SETTINGS);

    await clearMcpToolDefinitionCache();

    invokeMock.mockClear();
    invokeMock.mockResolvedValueOnce(SAMPLE_TOOLS_RESULT);
    await loadMcpToolDefinitions(ENABLED_SETTINGS);
    expect(invokeMock).toHaveBeenCalled();
  });
});
