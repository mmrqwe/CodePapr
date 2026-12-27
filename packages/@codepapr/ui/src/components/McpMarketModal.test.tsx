// @vitest-environment jsdom
import { act, StrictMode, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapOfficialRegistry } from '../tools/mcpMarketApi';
import { useAgentStore } from '../store/agentStore';
import { queueSettingsFormSave } from '../utils/settingsFormStorage';
import { normalizeMcpServer, type McpSettings } from '../utils/mcpTypes';
import type { MarketMCPListing } from '../utils/mcpMarketTypes';
import { McpMarketModal, listingToServerConfig } from './McpMarketModal';

const mock = vi.hoisted(() => ({
  fetch: vi.fn(), preview: vi.fn(), save: vi.fn(), setSettings: vi.fn(), disconnect: vi.fn(),
  sync: vi.fn(), change: vi.fn(),
}));
const base: McpSettings = { enabled: false, exposeTools: false, resultMaxBytes: 200_000, servers: [] };

vi.mock('../store/agentStore', async () => {
  const { create } = await import('zustand');
  return {
    useAgentStore: create(() => ({
      settings: { lang: 'en', mcp: { enabled: false, exposeTools: false, servers: [] } },
      setSettings: mock.setSettings, saveSettingsDraft: mock.save, settingsLoaded: true, _settingsPersistable: true,
    })),
  };
});
vi.mock('../tools/mcpMarketApi', async importOriginal => ({
  ...await importOriginal<typeof import('../tools/mcpMarketApi')>(),
  fetchMarketServers: mock.fetch,
}));
vi.mock('../tools/mcpTools', () => ({
  previewMcpServer: mock.preview, disconnectMcpServer: mock.disconnect, syncMcpSettings: mock.sync,
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
function server(title: string): MarketMCPListing {
  return mapOfficialRegistry({
    server: { name: 'acme/' + title, title, version: '1', description: 'Documentation',
      remotes: [{ type: 'streamable-http', url: `https://example.test/${title}` }] },
    _meta: {},
  });
}
function page(listings: MarketMCPListing[], nextCursor?: string) {
  return { listings, pagination: { nextCursor, hasMore: !!nextCursor, currentPage: 1 } };
}

function Draft({ initial }: { initial: McpSettings }) {
  const [value, setValue] = useState(initial);
  return <McpMarketModal mcp={value} onClose={vi.fn()} onMcpChange={next => { mock.change(next); setValue(next); }} />;
}

describe('McpMarketModal', () => {
  let container: HTMLDivElement;
  let root: Root;
  const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const open = async (initial: McpSettings | null = base) => {
    await act(async () => {
      root.render(initial ? <Draft initial={initial} /> : <McpMarketModal onClose={vi.fn()} />);
    });
    await tick();
  };
  const button = (text: string) => {
    const element = [...container.querySelectorAll<HTMLElement>('button')]
      .find(item => item.textContent?.trim() === text);
    if (!element) throw new Error(`Missing ${text} in ${container.textContent}`);
    return element;
  };
  const click = (text: string) => act(async () => { button(text).click(); });
  const confirmRemoval = () => act(async () => { container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')!.click(); });
  const search = async (query: string) => {
    await act(async () => {
      const input = container.querySelector('input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await tick(350);
  };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.resetAllMocks();
    useAgentStore.setState(state => ({ settings: { ...state.settings, mcp: base } }));
    mock.fetch.mockResolvedValue(page([server('Docs')]));
    mock.preview.mockResolvedValue({ success: true, tools: [], toolCount: 0 });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  it('ignores stale search and paging responses, and retries the current query', async () => {
    let late!: () => void;
    mock.fetch.mockResolvedValueOnce(page([server('First')], 'next'))
      .mockImplementationOnce(() => new Promise(resolve => { late = () => resolve(page([server('Old')])); }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page([server('Newest')]));
    await open();
    await click('Load More');
    await search('current');
    expect(container.textContent).toContain('offline');
    await click('Retry');
    expect(mock.fetch.mock.calls.at(-1)?.[0].search).toBe('current');
    await act(async () => { late(); });
    expect(container.textContent).toContain('Newest');
    expect(container.textContent).not.toContain('Old');
  });

  it('keeps the cursor after page failure, deduplicates entries and stops on a repeated cursor', async () => {
    mock.fetch.mockResolvedValueOnce(page([server('First')], 'next'))
      .mockRejectedValueOnce(new Error('page unavailable'))
      .mockResolvedValueOnce(page([server('First'), server('Second')], 'next'));
    await open();
    await click('Load More');
    expect(container.textContent).toContain('page unavailable');
    expect(container.textContent).toContain('First');
    await click('Retry');
    expect(mock.fetch.mock.calls.at(-1)?.[0].cursor).toBe('next');
    expect([...container.querySelectorAll('h3')].map(item => item.textContent)).toEqual(['First', 'Second']);
    expect(container.textContent).not.toContain('Load More');
  });

  it('can page past an empty filtered result and discards a stale detail panel', async () => {
    mock.fetch.mockResolvedValueOnce(page([server('First')], 'next'))
      .mockResolvedValueOnce(page([{ ...server('Local'), transport: { type: 'stdio' }, url: '' }]));
    await open();
    await click('First');
    await act(async () => {
      const transport = container.querySelector('select')!;
      transport.value = 'stdio';
      transport.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('First');
    await click('Load More');
    expect(container.textContent).toContain('Local');
  });

  it('displays a literal provider title even when it contains replacement syntax', async () => {
    const title = "Demo $& $' $$";
    mock.fetch.mockResolvedValue(page([{ ...server('Docs'), title }]));
    await open();
    await click('Install');
    expect(container.textContent).toContain(`Updated ${title} in your draft.`);
  });

  it('changes only the controlled settings draft and leaves active connections alone until save', async () => {
    await open();
    await click('Install');
    expect(mock.change).toHaveBeenCalledTimes(1);
    expect(mock.change.mock.calls[0][0].servers[0]).toMatchObject({ enabled: true, name: 'Docs' });
    expect(container.textContent).toContain('Save');
    await click('Docs');
    await click('Remove');
    expect(mock.change).toHaveBeenCalledTimes(1);
    await confirmRemoval();
    expect(mock.change.mock.calls.at(-1)?.[0].servers).toEqual([]);
    expect(mock.disconnect).not.toHaveBeenCalled();
    expect(mock.setSettings).not.toHaveBeenCalled();
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.sync).not.toHaveBeenCalled();
  });

  it('surfaces standalone persistence errors and never claims success or changes live settings', async () => {
    mock.save.mockRejectedValueOnce(new Error('disk full'));
    await open(null);
    await click('Install');
    expect(container.textContent).toContain('disk full');
    expect(mock.setSettings).not.toHaveBeenCalled();
    expect(mock.sync).not.toHaveBeenCalled();
    expect(button('Install')).toBeTruthy();
  });

  it('keeps pending standalone saves visible, prevents duplicate submissions and merges other queued installs', async () => {
    const close = vi.fn();
    const other = listingToServerConfig(server('Other'));
    let release!: () => void;
    const barrier = queueSettingsFormSave(() => new Promise(resolve => { release = resolve; }));
    await act(async () => { root.render(<McpMarketModal onClose={close} />); });
    await tick();
    const install = button('Install');
    await act(async () => { install.click(); install.click(); });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[title="Close"]')!.click();
      container.querySelector('[role=dialog]')!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
      useAgentStore.setState(state => ({ settings: { ...state.settings, mcp: { ...base, servers: [other] } } }));
      release();
      await barrier;
    });
    expect(close).not.toHaveBeenCalled();
    expect(mock.save).toHaveBeenCalledOnce();
    expect(mock.save.mock.calls[0]?.[0].mcp.servers.map((s: { name: string }) => s.name)).toEqual(['Other', 'Docs']);
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="Close"]')!.click(); });
    expect(close).toHaveBeenCalledOnce();
  });

  it('sends a single availability check under Strict Mode and installs an auth failure as disabled', async () => {
    mock.preview.mockResolvedValue({ success: false, message: '401 unauthorized', toolCount: 0, tools: [] });
    await act(async () => { root.render(<StrictMode><Draft initial={base} /></StrictMode>); });
    await tick();
    await click('Docs');
    expect(mock.preview).toHaveBeenCalledOnce();
    await click('Add to My Servers');
    expect(mock.change.mock.calls[0]?.[0].servers[0].enabled).toBe(false);
  });

  it('does not confuse a custom display name with a market ID or uninstall the wrong server', async () => {
    const custom = normalizeMcpServer({ id: 'local', name: server('Docs').name, env: 'KEY=fixture-local' });
    const match = listingToServerConfig(server('Docs'));
    await open({ ...base, servers: [custom, match] });
    await click('Docs');
    await click('Remove');
    await confirmRemoval();
    expect(mock.change.mock.calls.at(-1)?.[0].servers).toEqual([custom]);
  });

  it('does not remove a replacement installed while confirming the named server', async () => {
    const match = { ...listingToServerConfig(server('Docs')), name: 'Custom $& docs', headers: 'KEY: fixture-private' };
    const replace = (name: string) => useAgentStore.setState(state => ({
      settings: { ...state.settings, mcp: { ...base, servers: [{ ...match, name }] } },
    }));
    replace(match.name);
    await open(null);
    await click('Docs');
    await click('Remove');
    const warning = container.querySelector('[role="dialog"] [role="dialog"]');
    expect(warning?.textContent).toContain(match.name);
    expect(warning?.textContent).not.toContain('fixture-private');
    await act(async () => { replace('Replacement'); });
    await confirmRemoval();
    expect(mock.save).not.toHaveBeenCalled();
    expect(container.textContent).toContain('changed elsewhere');
    await click('Remove');
    expect(container.querySelector('[role="dialog"] [role="dialog"]')?.textContent).toContain('Replacement');
    await confirmRemoval();
    expect(mock.save).toHaveBeenCalledWith({ mcp: { ...base, servers: [] } });
  });

  it('distinguishes punctuation in registry names and recognizes old installs only on matching endpoints', async () => {
    const dotted = server('a.b');
    const plain = server('a_b');
    const old = { ...listingToServerConfig(dotted), id: 'acme_a_b' };
    mock.fetch.mockResolvedValue(page([dotted, plain]));
    await open({ ...base, servers: [old] });
    const cards = container.querySelectorAll('article');
    expect(cards[0].textContent).toContain('Installed');
    expect(cards[1].textContent).not.toContain('Installed');
    await click('Install');
    const servers = mock.change.mock.calls.at(-1)?.[0].servers;
    expect(servers).toHaveLength(2);
    expect(servers[1].id).not.toBe(old.id);
    expect(listingToServerConfig(dotted).id).not.toBe(servers[1].id);
    await click('a_b');
    await click('Remove');
    await confirmRemoval();
    expect(mock.change.mock.calls.at(-1)?.[0].servers).toEqual([old]);
  });

  it('shows failed remote previews, never marks failed probes available, and ignores old responses', async () => {
    let finish!: () => void;
    mock.fetch.mockResolvedValue(page([server('Docs'), server('Other')]));
    mock.preview.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ success: true, tools: [], toolCount: 7 });
    })).mockResolvedValueOnce({ success: false, message: '401 unauthorized', toolCount: 0, tools: [] });
    await open();
    await click('Docs');
    await click('Other');
    expect(container.textContent).toContain('Requires authentication');
    await act(async () => { finish(); });
    expect(container.textContent).not.toContain('Available');
  });
});
