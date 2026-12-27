// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { SettingsModal } from './SettingsModal';
import type { SettingsTab } from './settings/types';
import { normalizeSettings, useAgentStore, type Settings } from '../store/agentStore';
import { useThemeStore } from '../store/themeStore';
import { getBuiltinTheme } from '../theme/themes';
import { usePermissionStore } from '../papr/permissionStore';
import { getTranslation } from '../utils/i18n';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';
import { loadAppSettings } from '../utils/appSettingsStorage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const t = getTranslation('en');
let root: Root;
let host: HTMLDivElement;
const overrides = {
  '/project::tool': { local: 'read', network: false },
  '/project::other': { local: 'none', network: false },
  '/project::folder::tool': { local: 'none', network: false },
  '/second::tool': { local: 'none', network: false },
  '::tool': { local: 'read', network: false },
  legacy: { local: 'read', network: false },
};
const permissions = { defaultLocal: 'write', defaultNetwork: true, appOverrides: overrides };
const selected = (selector: string) => host.querySelector<HTMLButtonElement>(selector)!;
const reset = () => selected('button[title="' + t.settingsResetTab + '"]');
const confirm = () => selected('[data-action="confirm-delete"]');
const click = (button: HTMLElement) => act(async () => { button.click(); });
const save = () => click(selected('button[title="' + t.settingsSaveTip + '"]'));
const saved = () => useAgentStore.getState().settings;
const cancel = () => act(async () => {
  document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
});

async function open(tab: SettingsTab, patch: Partial<Settings> = {}, workspacePath = '/project/') {
  useAgentStore.setState({
    settings: normalizeSettings({ lang: 'en', ...patch }), settingsLoaded: true, _settingsPersistable: true,
    showSettings: true, workspacePath, _agent: null,
  });
  await act(async () => root.render(<SettingsModal initialTab={tab} />));
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.mockReset().mockResolvedValueOnce({ settingsJson: null });
  await loadAppSettings();
  rpc.mockReset().mockImplementation(async command => command === 'papr_get_app_settings' ? permissions : null);
  usePermissionStore.getState().clearAll();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('confirms only this workspace’s permission resets, retaining global, legacy and other project restrictions', async () => {
  await open('app');
  reset().focus();
  await click(reset());
  const warning = selected('[role="dialog"] [role="dialog"]');
  expect(warning?.textContent).toContain('/project');
  expect(warning?.textContent).toContain('2');
  await cancel();
  expect(document.activeElement).toBe(reset());
  expect(hasUnsavedDrafts()).toBe(false);
  await click(reset());
  await click(confirm());
  expect(rpc).not.toHaveBeenCalledWith('papr_set_app_settings', expect.anything());
  await save();
  const retained = Object.fromEntries(Object.entries(overrides).slice(2));
  expect(rpc).toHaveBeenCalledWith('papr_set_app_settings', expect.objectContaining({
    settings: { expected: permissions, desired: { ...permissions, appOverrides: retained } },
  }));
});

it('dismisses a pending confirmation when the active project changes', async () => {
  await open('app');
  await click(reset());
  expect(confirm()).toBeTruthy();
  await act(async () => { useAgentStore.setState({ workspacePath: '/second' }); });
  expect(confirm()).toBeNull();
  expect(hasUnsavedDrafts()).toBe(false);
});

it.each(['', '/third'])('does not clear other overrides if %j has none', async path => {
  await open('app', {}, path);
  expect(reset().disabled).toBe(true);
  await save();
  expect(rpc).not.toHaveBeenCalledWith('papr_set_app_settings', expect.anything());
});

it('resets public MCP switches without touching custom servers or credentials on edited presets', async () => {
  const mcp = normalizeSettings({}).mcp;
  mcp.enabled = true;
  mcp.servers[0] = { ...mcp.servers[0]!, env: 'TOKEN=fixture', enabled: true };
  mcp.servers.push({ ...mcp.servers[0]!, id: 'mine', name: 'Mine', transport: 'streamable-http',
    url: 'https://example.invalid', headers: 'X-Route: fixture' });
  await open('mcp', { mcp });
  const before = saved().mcp.servers;
  await click(reset());
  await save();
  expect(saved().mcp.enabled).toBe(false);
  expect(saved().mcp.servers).toEqual(before);
});

it('restores appearance preferences without removing imported themes', async () => {
  const custom = { name: 'Ocean', mode: 'dark' as const, tokens: getBuiltinTheme('paper-dark')!.tokens };
  await open('appearance', { darkTheme: 'ocean', customThemes: { ocean: custom } });
  await click(reset());
  await save();
  expect(saved().darkTheme).toBe('paper-dark');
  expect(saved().customThemes.ocean).toEqual(custom);
});

it('confirms the named theme before replacing an active slot and preserves the other custom themes', async () => {
  const dark = { name: 'Ocean $&', mode: 'dark' as const, tokens: getBuiltinTheme('paper-dark')!.tokens };
  const light = { name: 'Sky', mode: 'light' as const, tokens: getBuiltinTheme('paper-light')!.tokens };
  await open('appearance', { darkTheme: 'ocean', lightTheme: 'sky', followSystem: false, themeMode: 'dark',
    customThemes: { ocean: dark, sky: light } });
  const remove = selected('button[title="' + t.themeCustomDelete + '"]');
  remove.focus();
  await click(remove);
  expect(selected('[role="dialog"] [role="dialog"]')?.textContent).toContain(dark.name);
  await cancel();
  expect(document.activeElement).toBe(remove);
  expect(hasUnsavedDrafts()).toBe(false);
  expect(useThemeStore.getState().resolvedThemeId).toBe('ocean');
  await click(remove);
  await click(confirm());
  expect(saved().customThemes.ocean).toEqual(dark);
  expect(useThemeStore.getState().resolvedThemeId).toBe('paper-dark');
  expect(document.activeElement).toBe(selected('[aria-pressed="true"]'));
  await save();
  expect(saved().customThemes).toEqual({ sky: light });
  expect(saved()).toMatchObject({ darkTheme: 'paper-dark', lightTheme: 'sky' });
});

it('keeps explicit model assignments when the built-in profiles are gone', async () => {
  const sample = normalizeSettings({}).modelProfiles[0]!;
  const modelProfiles = ['first', 'chosen'].map(id => ({ ...sample, id, name: id, apiKey: 'fixture-' + id }));
  await open('llm', { modelProfiles, primaryProfileId: 'chosen', fastProfileId: 'first', fastModelEnabled: false, maxToolRounds: 3 });
  const before = saved().modelProfiles;
  await click(reset());
  await save();
  expect(saved().modelProfiles).toEqual(before);
  expect(saved().primaryProfileId).toBe('chosen');
  expect(saved().fastProfileId).toBe('first');
  expect(saved().fastModelEnabled).toBe(false);
  expect(saved().maxToolRounds).toBe(normalizeSettings({}).maxToolRounds);
});

it('restores only the selected prompt after an explicit confirmation', async () => {
  await open('mentor', { explorePrompt: 'my-explore', scoutPrompt: 'my-scout', mentorPrompt: 'my-mentor' });
  const promptReset = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Reset to default')!;
  await click(promptReset);
  expect(selected('[role="dialog"] [role="dialog"]')?.textContent).toContain(t.subAgentExplore);
  await cancel();
  expect(hasUnsavedDrafts()).toBe(false);
  await click(promptReset);
  await click(confirm());
  await save();
  expect(saved()).toMatchObject({ explorePrompt: '', scoutPrompt: 'my-scout', mentorPrompt: 'my-mentor' });
});

it('warns before removing connection parameters from one preset without revealing the values', async () => {
  const mcp = normalizeSettings({}).mcp;
  mcp.servers[0]!.env = 'TOKEN=fixture-value';
  mcp.servers[1]!.env = 'OTHER=unaffected';
  await open('mcp', { mcp });
  const presetReset = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'Reset preset')!;
  await click(presetReset);
  const warning = selected('[role="dialog"] [role="dialog"]');
  expect(warning?.textContent).toContain(mcp.servers[0]!.name);
  expect(warning.textContent).not.toContain('fixture-value');
  await cancel();
  expect(hasUnsavedDrafts()).toBe(false);
  await click(presetReset);
  await click(confirm());
  await save();
  expect(saved().mcp.servers[0]!.env).not.toContain('fixture-value');
  expect(saved().mcp.servers[1]!.env).toBe('OTHER=unaffected');
});

it('retains a dark system preview when turning off follow system, including on restart', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  await open('appearance', { followSystem: true, themeMode: 'light' });
  expect(useThemeStore.getState().mode).toBe('dark');
  await click(selected('input[title="' + t.themeFollowSystemDesc + '"]'));
  await save();
  expect(saved().followSystem).toBe(false);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  useThemeStore.getState().applyFromSettings(saved());
  expect(useThemeStore.getState().mode).toBe('dark');
});

it.each(['search', 'mentor'] as const)('allows cancelling removal of personal %s settings without showing contents', async tab => {
  await open(tab, { searxngBaseUrl: 'https://example.invalid/fixture-private', scoutPrompt: 'fixture-private' });
  await click(reset());
  expect(confirm()).toBeTruthy();
  expect(selected('[role="dialog"] [role="dialog"]').textContent).not.toContain('fixture-private');
  await cancel();
  expect(hasUnsavedDrafts()).toBe(false);
  await click(reset());
  await click(confirm());
  await save();
  expect(tab === 'search' ? saved().searxngBaseUrl : saved().scoutPrompt).toBe('');
});
