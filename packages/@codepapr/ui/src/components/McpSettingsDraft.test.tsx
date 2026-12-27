// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { loadMcpToolDefinitions, registerMcpTools } from '../tools/mcpTools';
import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { normalizeMcpServer, normalizeMcpSettings } from '../utils/mcpTypes';
import { SettingsModal } from './SettingsModal';
import { McpSettingsModal } from './McpSettingsModal';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const commands = () => rpc.mock.calls.map(([cmd]) => cmd);
const store = useAgentStore.getState;
const remote = normalizeMcpServer({
  id: 'remote', name: 'RemoteDocs', enabled: true, transport: 'streamable-http',
  url: 'https://old.example.test/mcp', headers: 'Authorization: Bearer fixture-remote',
});
const local = normalizeMcpServer({
  id: 'worker', name: 'LocalDocs', enabled: true, command: 'node', args: 'server.js', env: 'TOKEN=fixture-local',
});
const ok = { tools: [{
  serverId: remote.id, serverName: remote.name, toolName: 'docs', displayName: 'mcp__remote__docs',
  description: 'Available reference', inputSchema: {},
}], errors: [] };
const rpcDefault = async (cmd: string) => {
  if (cmd === 'mcp_list_status') return [];
  if (cmd === 'mcp_list_tools' || cmd === 'mcp_preview_draft') return ok;
  if (cmd === 'mcp_test_server') return { success: true, message: 'Connected', serverName: remote.name };
  return null;
};
let root: Root;
let container: HTMLDivElement;

function button(label: string) {
  const target = [...container.querySelectorAll('button')].find(item =>
    item.textContent === label || item.textContent?.startsWith(label + 'custom'));
  if (!target) throw new Error('Missing button ' + label);
  return target;
}
const click = (label: string) => act(async () => { button(label).click(); });
const confirmRemoval = () => act(async () => { container.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')!.click(); });
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});
const input = (value: string) => [...container.querySelectorAll('input')].find(item => item.value === value)!;

async function open(server: string) {
  await act(async () => { root.render(<SettingsModal initialTab="mcp" />); });
  await click(server);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  rpc.mockReset().mockImplementation(rpcDefault);
  useAgentStore.setState({
    settings: normalizeSettings({ lang: 'en', mcp: normalizeMcpSettings({
      enabled: true, exposeTools: true, servers: [remote, local],
    }) }),
    showSettings: true, settingsLoaded: true, _settingsPersistable: true, workspacePath: '', _agent: null,
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MCP drafts', () => {
  it('keeps unfinished server fields unchanged when an unrelated number loses focus', async () => {
    await open(local.name);
    const name = input(local.name);
    const args = input(local.args);
    await type(name, '');
    await type(args, local.args + '  ');
    const limit = container.querySelector<HTMLInputElement>('aside input[type=number]')!;
    act(() => { limit.focus(); limit.blur(); });
    expect(name.value).toBe('');
    expect(args.value).toBe(local.args + '  ');
    expect(commands()).not.toContain('save_app_settings');
  });

  it('keeps an incomplete command argument when changing the model on another tab', async () => {
    await open(local.name);
    await type(input(local.args), local.args + '  ');
    await click('LLM');
    const primary = container.querySelector<HTMLSelectElement>('fieldset select')!;
    act(() => {
      primary.selectedIndex = primary.selectedIndex === 0 ? 1 : 0;
      primary.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('MCP');
    await click(local.name);
    expect(input(local.args + '  ')).toBeTruthy();
    expect(commands()).not.toContain('save_app_settings');
  });

  it.each([local, remote])('clears and retypes MCP result and timeout bounds on $transport without changing another server', async server => {
    await open(server.name);
    const limit = container.querySelector<HTMLInputElement>('aside input[type=number]')!;
    const timeout = container.querySelector<HTMLInputElement>('main input[type=number]')!;
    await type(limit, '');
    expect(limit.value).toBe('');
    await type(limit, '9000000');
    timeout.focus();
    await type(timeout, '');
    expect(timeout.value).toBe('');
    await type(timeout, '2');
    await click('Save');
    const mcp = store().settings.mcp;
    expect(mcp.resultMaxBytes).toBe(5_000_000);
    expect(mcp.servers.find(item => item.id === server.id)?.timeoutSeconds).toBe(5);
    expect(mcp.servers.find(item => item.id === (server === local ? remote.id : local.id))?.timeoutSeconds).toBe(60);
  });

  it.each([
    [{ ...remote, headers: '', url: remote.url + '?access_token=fixture' }, 'https://new.example.test/mcp?access_token=fixture'],
    [{ ...local, env: '', args: 'server.js --token fixture' }, 'alternate.js --token fixture'],
    [{ ...local, env: '', args: 'postgres://agent:fixture@old.example.test/db' }, 'postgres://agent:fixture@new.example.test/db'],
  ])('confirms reusing embedded parameters on a different destination', async (server, changed) => {
    useAgentStore.setState(state => ({ settings: { ...state.settings,
      mcp: normalizeMcpSettings({ enabled: true, exposeTools: true, servers: [server] }),
    } }));
    await open(server.name);
    const value = server.transport === 'stdio' ? server.args : server.url;
    await type(input(value), changed);
    vi.mocked(window.confirm).mockReturnValue(false);
    await click('Test');
    expect(window.confirm).toHaveBeenCalledOnce();
    expect(String(vi.mocked(window.confirm).mock.calls[0][0])).not.toContain('fixture');
    expect(commands()).not.toContain('mcp_preview_draft');
  });
  it('never republishes a discovery response from before the server was removed', async () => {
    const old = store().settings.mcp;
    let finish!: () => void;
    rpc.mockImplementation(async cmd => {
      if (cmd === 'mcp_list_tools') return new Promise(resolve => { finish = () => resolve(ok); });
      return rpcDefault(cmd);
    });
    const discovery = loadMcpToolDefinitions(old, { refresh: true });
    await open(remote.name);
    await click('Remove');
    await confirmRemoval();
    await click('Save');
    expect(commands()).toContain('mcp_update_settings');
    rpc.mockClear();
    finish();
    expect((await discovery).definitions).toEqual([]);
    expect(commands()).not.toContain('cache_set');
    expect((await loadMcpToolDefinitions(old)).definitions).toEqual([]);
    expect(commands()).not.toContain('mcp_update_settings');
    expect(commands()).not.toContain('mcp_list_tools');
  });

  it('keeps other edits usable and blocks stale tools after MCP settings change mid-turn', async () => {
    const before = store().settings.mcp;
    const tools = await loadMcpToolDefinitions(before, { refresh: true });
    const registry = new ToolRegistry();
    registerMcpTools(registry, before, tools.definitions, tools.toolMappings);
    const run = () => registry.execute(tools.definitions[0].name, {});
    rpc.mockImplementation(async cmd => cmd === 'mcp_call_tool' ? { result: { value: 'ok' } } : rpcDefault(cmd));
    useAgentStore.setState({ settings: normalizeSettings({ ...store().settings, systemPrompt: 'Another prompt' }) });
    await expect(run()).resolves.toMatchObject({ result: { value: 'ok' } });
    rpc.mockClear();
    const pending = run();
    useAgentStore.setState({ settings: { ...store().settings, mcp: { ...before, enabled: false } } });
    await expect(pending).rejects.toThrow('MCP settings changed');
    await expect(run()).rejects.toThrow('MCP settings changed');
    expect(commands()).not.toContain('mcp_call_tool');
  });

  it('installs a registry entry into a draft, configures its required header, previews and retries saving', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const url = 'https://registry.example.test/mcp';
    const fetch = vi.fn(async () => ({
      ok: true, json: async () => ({
        servers: [{ server: {
          name: 'example.registry/reference', title: 'Reference', description: 'Documentation', version: '1',
          remotes: [{ type: 'streamable-http', url, headers: [{ name: 'X-Access-Key', isRequired: true }] }],
        } }],
        metadata: {},
      }),
    }));
    vi.stubGlobal('fetch', fetch);
    await open(remote.name);
    await click('Browse Market');
    await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    await click('Install');
    await act(async () => { container.querySelector<HTMLButtonElement>('button[title="Close"]')!.click(); });
    expect(fetch).toHaveBeenCalledOnce();
    expect(input(url)).toBeTruthy();
    expect(commands()).not.toContain('save_app_settings');
    expect(commands()).not.toContain('mcp_preview_server');
    const enable = container.querySelector<HTMLInputElement>('main input[type=checkbox]')!;
    expect(enable.checked).toBe(false);
    const field = container.querySelector('main textarea') as HTMLTextAreaElement;
    expect(field.value).toBe('X-Access-Key: YOUR_X_ACCESS_KEY_HERE');
    expect(field.labels?.[0]?.textContent).toBe('Headers');
    await type(field, 'X-Access-Key: fixture-market');
    await act(async () => { enable.click(); });
    rpc.mockImplementation(async cmd => {
      if (cmd === 'mcp_preview_draft') return { tools: [], errors: [{ serverId: 'reference', message: 'offline' }] };
      if (cmd === 'save_app_settings') throw new Error('disk full');
      return rpcDefault(cmd);
    });
    await click('Test');
    expect(container.textContent).toContain('offline');
    expect(container.textContent).not.toContain('0 tools');
    await click('Save');
    expect(container.textContent).toContain('disk full');
    expect(store().settings.mcp.servers.some(server => server.url === url)).toBe(false);
    expect(commands()).not.toContain('mcp_update_settings');
    rpc.mockImplementation(rpcDefault);
    await click('Refresh tools');
    expect(container.textContent).toContain('Available reference');
    expect(container.textContent).not.toContain('offline');
    await click('Save');
    expect(store().settings.mcp.servers.find(server => server.url === url)?.enabled).toBe(true);
    const sync = rpc.mock.calls.find(([command]) => command === 'mcp_update_settings');
    expect(JSON.stringify(sync?.[1])).toContain('fixture-market');
    expect(JSON.stringify(rpc.mock.calls.filter(([command]) => command === 'cache_set'))).not.toContain('fixture-market');
    expect(commands()).not.toContain('mcp_list_tools');
    expect(window.confirm).not.toHaveBeenCalled();
  });

  it('refreshes published tools for a saved setup and shows only tools for the selected server', async () => {
    rpc.mockImplementation(async cmd => {
      if (cmd === 'mcp_list_tools') return {
        tools: [...ok.tools, { ...ok.tools[0], serverId: local.id, toolName: 'local', description: 'Unrelated' }],
        errors: [],
      };
      return rpcDefault(cmd);
    });
    await open(remote.name);
    await click('Test');
    expect(commands()).toContain('mcp_test_server');
    await click('Refresh tools');
    expect(commands()).toContain('mcp_list_tools');
    expect(commands()).not.toContain('mcp_preview_draft');
    expect(container.textContent).toContain('Available reference');
    expect(container.textContent).not.toContain('Unrelated');
    await click(local.name);
    expect(container.textContent).not.toContain('Available reference');
  });

  it.each([
    [remote.name, remote.url, 'https://other.example.test/mcp', 'fixture-remote'],
    [local.name, local.command, 'another-launcher', 'fixture-local'],
    [local.name, local.args, 'another.js', 'fixture-local'],
  ])('confirms inherited connection data on testing and saving a changed %s target', async (name, original, changed, secret) => {
    await open(name);
    await type(input(original), changed);
    vi.mocked(window.confirm).mockReturnValue(false);
    await click('Test');
    await click('Refresh tools');
    await click('Save');
    expect(window.confirm).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(vi.mocked(window.confirm).mock.calls)).not.toContain(secret);
    expect(commands()).not.toContain('mcp_preview_draft');
    expect(commands()).not.toContain('mcp_list_tools');
    expect(commands()).not.toContain('mcp_test_server');
    expect(commands()).not.toContain('save_app_settings');
    expect(store().showSettings).toBe(true);
    vi.mocked(window.confirm).mockReturnValue(true);
    await click('Test');
    const call = rpc.mock.calls.find(([cmd]) => cmd === 'mcp_preview_draft');
    const { settings, serverId } = call?.[1] as { settings: { servers: unknown[] }; serverId: string };
    expect(serverId).toBe(name === remote.name ? remote.id : local.id);
    expect(settings.servers).toHaveLength(1);
    expect(JSON.stringify(settings.servers)).toContain(secret);
    expect(commands()).not.toContain('cache_set');
    await click('Save');
    expect(commands().indexOf('mcp_update_settings')).toBeGreaterThan(commands().indexOf('save_app_settings'));
    expect(store().showSettings).toBe(false);
  });

  it('does not truncate a partially typed argument or ask to reuse replaced credentials', async () => {
    await open(local.name);
    const args = input(local.args);
    await type(args, 'server.js ');
    expect(args.value).toBe('server.js ');
    await type(args, 'server.js --verbose');
    await type(container.querySelector('main textarea')!, 'TOKEN=new-fixture');
    await click('Save');
    expect(window.confirm).not.toHaveBeenCalled();
    expect(store().settings.mcp.servers.find(item => item.id === local.id)).toMatchObject({
      args: 'server.js --verbose', env: 'TOKEN=new-fixture',
    });
  });

  it('names the selected server without credentials and keeps the selection on cancellation', async () => {
    await open(remote.name);
    const remove = button('Remove');
    remove.focus();
    await click('Remove');
    const warning = container.querySelector('[role="dialog"] [role="dialog"]');
    expect(warning?.textContent).toContain(remote.name);
    expect(warning?.textContent).not.toContain('fixture-remote');
    await act(async () => { warning!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(remove);
    expect(hasUnsavedDrafts()).toBe(false);
    await click('Remove');
    await confirmRemoval();
    expect(input(remote.url)).toBeUndefined();
    expect(document.activeElement).toBe(container.querySelector('aside [aria-current="true"]'));
    expect(store().settings.mcp.servers).toContainEqual(remote);
    expect(commands()).not.toContain('mcp_update_settings');
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(store().showSettings).toBe(false);
  });

  it('does not disconnect live servers on draft disable, delete, or cancel', async () => {
    await open(remote.name);
    await act(async () => { container.querySelector<HTMLInputElement>('main input[type=checkbox]')!.click(); });
    await click('Remove');
    await confirmRemoval();
    await click('Cancel');
    expect(commands()).not.toContain('mcp_disconnect_server');
    expect(commands()).not.toContain('mcp_update_settings');
    expect(commands()).not.toContain('save_app_settings');
    expect(store().settings.mcp.servers.find(item => item.id === remote.id)).toMatchObject({ enabled: true });
  });

  it('leaves the original config and connections untouched on persistence failure and commits on retry', async () => {
    await open(remote.name);
    await click('Remove');
    await confirmRemoval();
    rpc.mockImplementation(async cmd => {
      if (cmd === 'save_app_settings') throw new Error('disk full');
      return rpcDefault(cmd);
    });
    await click('Save');
    expect(container.textContent).toContain('disk full');
    expect(store().settings.mcp.servers.some(item => item.id === remote.id)).toBe(true);
    expect(commands()).not.toContain('mcp_disconnect_server');
    expect(commands()).not.toContain('mcp_update_settings');
    rpc.mockImplementation(rpcDefault);
    await click('Save');
    expect(store().settings.mcp.servers.some(item => item.id === remote.id)).toBe(false);
    expect(commands().filter(cmd => cmd === 'mcp_update_settings')).toHaveLength(1);
  });

  it('keeps a failed draft refresh isolated from published tools and the next selected server', async () => {
    await open(remote.name);
    await type(input(remote.url), 'https://changed.example.test/mcp');
    let finish!: () => void;
    rpc.mockImplementation(async cmd => {
      if (cmd === 'mcp_preview_draft') return new Promise(resolve => {
        finish = () => resolve({ ...ok, errors: [{ serverId: remote.id, message: 'old error' }] });
      });
      return rpcDefault(cmd);
    });
    await click('Refresh tools');
    await click(local.name);
    await act(async () => { finish(); });
    expect(container.textContent).not.toContain('old error');
    expect(container.textContent).not.toContain('Available reference');
    expect(commands()).not.toContain('mcp_list_tools');
    expect(commands()).not.toContain('cache_set');
    expect(commands()).not.toContain('cache_remove');
  });

  it.each([false, true])('retries only MCP refresh with the current settings (standalone %s)', async standalone => {
    const close = vi.fn();
    if (standalone) {
      await act(async () => { root.render(<McpSettingsModal onClose={close} />); });
      await click(remote.name);
    } else await open(remote.name);
    await click('Remove');
    await confirmRemoval();
    expect(hasUnsavedDrafts()).toBe(true);
    rpc.mockImplementation(async cmd => {
      if (cmd === 'mcp_update_settings') throw new Error('fixture-private');
      return rpcDefault(cmd);
    });
    await click('Save');
    expect(container.textContent).toContain('Settings saved');
    expect(container.textContent).not.toContain('fixture-private');
    expect(store().settings.mcp.servers.some(item => item.id === remote.id)).toBe(false);
    expect(hasUnsavedDrafts()).toBe(false);
    const latest = normalizeMcpSettings({ enabled: true, servers: [{ ...local, name: 'Newer version' }] });
    await act(async () => {
      useAgentStore.setState(state => ({ settings: { ...state.settings, mcp: latest } }));
    });
    rpc.mockImplementation(rpcDefault);
    await click('Save');
    expect(store().settings.mcp.servers.find(item => item.id === local.id)?.name).toBe('Newer version');
    expect(commands().filter(command => command === 'save_app_settings')).toHaveLength(1);
    const refreshes = rpc.mock.calls.filter(([cmd]) => cmd === 'mcp_update_settings');
    expect(refreshes).toHaveLength(2);
    expect(refreshes[1]?.[1]).toMatchObject({
      settings: { servers: expect.arrayContaining([expect.objectContaining({ name: 'Newer version' })]) },
    });
    if (standalone) expect(close).toHaveBeenCalledOnce();
    else expect(store().showSettings).toBe(false);
  });

  it('keeps the standalone editor open and the draft intact on a rejected save', async () => {
    const close = vi.fn();
    await act(async () => { root.render(<McpSettingsModal onClose={close} />); });
    await click(remote.name);
    await type(input(remote.name), 'Renamed');
    rpc.mockImplementation(async cmd => {
      if (cmd === 'save_app_settings') throw new Error('read only');
      return rpcDefault(cmd);
    });
    await click('Save');
    expect(close).not.toHaveBeenCalled();
    expect(input('Renamed')).toBeTruthy();
    expect(store().settings.mcp.servers.some(item => item.name === 'Renamed')).toBe(false);
    expect(container.textContent).toContain('read only');
    rpc.mockImplementation(rpcDefault);
    await click('Save');
    expect(close).toHaveBeenCalledOnce();
  });
});
