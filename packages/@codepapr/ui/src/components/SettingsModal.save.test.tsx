// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { SettingsModal } from './SettingsModal';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';
import type { SettingsTab } from './settings/types';
import { normalizeSettings, useAgentStore, type Settings } from '../store/agentStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { usePermissionStore } from '../papr/permissionStore';
import { beginAppWorkspace } from '../papr/appWorkspaceLifecycle';
import { flushSettingsFormSaves } from '../utils/settingsFormStorage';
import { loadAppSettings, queueAppSettingsSave } from '../utils/appSettingsStorage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const initial = { defaultLocal: 'read' as const, defaultNetwork: false, appOverrides: {} };
const store = useAgentStore.getState;
const permissions = usePermissionStore.getState;
const renders = vi.fn();
let root: Root;
let container: HTMLDivElement;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function render(initialTab?: SettingsTab) {
  await act(async () => {
    root.render(<Profiler id="form" onRender={renders}><SettingsModal initialTab={initialTab} /></Profiler>);
  });
}

function button(selector: string) {
  const element = container.querySelector<HTMLButtonElement>(selector);
  if (!element) throw new Error(`Missing button ${selector}`);
  return element;
}

function click(selector: string) {
  return act(async () => { button(selector).click(); });
}

const save = 'button[title^="保存当前设置"]';
const voice = 'input[title="主界面显示语音控件。"]';
const network = 'button[role="switch"]';
const saved = () => rpc.mock.calls.filter(([command]) => command === 'save_app_settings')
  .map(([, args]) => JSON.parse((args as { settingsJson: string }).settingsJson) as Settings);
const appSaves = () => rpc.mock.calls.filter(([command]) => command === 'papr_set_app_settings');

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Reset the previous fixture's revision before exercising an older host.
  rpc.mockReset().mockResolvedValueOnce({ settingsJson: null });
  await loadAppSettings();
  rpc.mockReset().mockImplementation(async (cmd) => cmd === 'papr_get_app_settings' ? initial : null);
  permissions().clearAll();
  useAgentStore.setState({
    settings: normalizeSettings({ lang: 'zh-CN' }), showSettings: true,
    settingsLoaded: true, _settingsPersistable: true, workspacePath: '', _agent: null,
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('opens the requested tab in a labelled dialog and skips permission reads and writes for an untouched form', async () => {
  await render('llm');
  const label = container.querySelector('[role="dialog"]')?.getAttribute('aria-labelledby');
  expect(document.getElementById(label!)?.textContent).toBeTruthy();
  expect(button('[aria-pressed="true"]').textContent).toBe('LLM');
  expect(container.querySelectorAll('.grid-cols-9 > button')).toHaveLength(9);
  renders.mockClear();
  await act(async () => { useAgentStore.setState({ messages: [], workspaceMutationVersion: 13 }); });
  expect(renders).not.toHaveBeenCalled();
  await click(save);
  expect(rpc).not.toHaveBeenCalledWith('papr_get_app_settings');
  expect(saved()).toEqual([]);
  expect(store().showSettings).toBe(false);
});

it('keeps Tab in the dialog, ignores IME Escape and cancels only the active layer before restoring focus', async () => {
  const opener = document.body.appendChild(document.createElement('button'));
  const key = (value: string, overrides?: KeyboardEventInit) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {
      key: value, cancelable: true, bubbles: true, ...overrides,
    }));
  });
  try {
    opener.focus();
    await render('llm');
    expect(document.activeElement).toBe(button('[aria-pressed="true"]'));
    button(save).focus();
    await key('Tab');
    expect(document.activeElement).toBe(button('button[aria-label="取消"]'));
    await key('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(button(save));

    const edit = Array.from(container.querySelectorAll('button')).find((el) => el.textContent?.trim() === '编辑配置')!;
    edit.focus();
    await act(async () => { edit.click(); });
    await key('Escape', { isComposing: true });
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await key('Escape');
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(document.activeElement).toBe(edit);
    expect(store().showSettings).toBe(true);
    await key('Escape');
    expect(store().showSettings).toBe(false);
    expect(saved()).toEqual([]);
    await act(async () => { root.render(null); });
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

it('keeps newer recent projects and theme changes while saving only an edited preference', async () => {
  await render();
  expect(button('[aria-pressed="true"]').textContent).toBe('通用');
  await click(voice);
  const recentWorkspaces = [{ path: '/new', name: 'new', lastOpenedAt: 1, pinned: false }];
  await act(async () => {
    useAgentStore.setState({ settings: { ...store().settings, recentWorkspaces, accent: '#333333' } });
  });
  await click(save);
  expect(saved()).toHaveLength(1);
  expect(saved()[0]).toMatchObject({ recentWorkspaces, accent: '#333333', experimentalVoice: true });
});

it('starts each selected tab at its first setting without discarding the previous draft', async () => {
  await render();
  await click(voice);
  const body = container.querySelector('fieldset')!;
  body.scrollTop = 500;
  await click('.grid-cols-9 > button:nth-child(3)');
  expect(container.querySelector('fieldset')?.scrollTop).toBe(0);
  await click('.grid-cols-9 > button:first-child');
  expect(container.querySelector<HTMLInputElement>(voice)?.checked).toBe(true);
});

it('associates each general select with its visible label', async () => {
  await render();
  const controls = [...container.querySelectorAll('select')];
  expect(controls.length).toBeGreaterThanOrEqual(2);
  for (const select of controls) expect(select.labels?.[0]?.textContent).toBe(select.title);
});

it('labels each model role, provider and action in English without changing the stored profile names', async () => {
  const settings = normalizeSettings({ lang: 'en', fastModelEnabled: true, mentorEnabled: true });
  useAgentStore.setState({ settings });
  await render('llm');
  expect(container.textContent).not.toMatch(/[\u3400-\u9fff]/);
  for (const role of ['Primary Model', 'Fast Model', 'Mentor Model']) {
    const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${role}"]`)!;
    expect(select.options[0]?.textContent).toBe(`DeepSeek Official (${settings.modelProfiles[0]!.model})`);
    expect(select.options[1]?.textContent).toContain('DeepSeek Flash (Fast)');
    expect(button(`button[aria-label="Test Connection · ${role}"]`)).toBeTruthy();
  }
  for (const action of ['Edit Profile', 'Duplicate Profile', 'Delete Profile', 'Test Connection']) {
    expect(button(`button[aria-label="${action} · Local Model"]`)).toBeTruthy();
  }
  await click('button[aria-label="Edit Profile · DeepSeek Official"]');
  expect(container.querySelector<HTMLInputElement>('input[aria-label="Profile Name"]')?.value).toBe('DeepSeek Official');
  expect(button('[role="dialog"] [role="dialog"] button[aria-pressed="true"]').textContent).toBe('DeepSeek Official');
  const model = container.querySelector<HTMLInputElement>('input[aria-label="Model Name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(model, 'model-fixture');
    model.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const commit = Array.from(container.querySelectorAll('button')).find((entry) => entry.textContent === 'Save Profile')!;
  await act(async () => { commit.click(); });
  await click('button[title^="Save the current settings"]');
  expect(saved()[0]?.modelProfiles[0]?.model).toBe('model-fixture');
  expect(saved()[0]?.modelProfiles.map(({ id, name }) => [id, name])).toEqual(
    settings.modelProfiles.map(({ id, name }) => [id, name]),
  );
});

it('keeps a renamed built-in and a user profile named after a built-in when switching language', async () => {
  const settings = normalizeSettings({ lang: 'zh-CN' });
  const renamed = { ...settings.modelProfiles[0]!, name: '研发组专用' };
  const imported = { ...settings.modelProfiles[1]!, id: 'imported', name: '本地模型 (Local)' };
  useAgentStore.setState({ settings: normalizeSettings({ ...settings, modelProfiles: [renamed, imported] }) });
  await render();
  const language = container.querySelector('select')!;
  await act(async () => {
    language.value = 'en';
    language.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click('.grid-cols-9 > button:nth-child(3)');
  expect(button('button[aria-label="Edit Profile · 研发组专用"]')).toBeTruthy();
  expect(button('button[aria-label="Edit Profile · 本地模型 (Local)"]')).toBeTruthy();
  expect(container.querySelector('select[aria-label="Primary Model"]')?.textContent).toContain('DeepSeek Official');
  await click('button[title^="Save the current settings"]');
  expect(saved()[0]?.modelProfiles.map((profile) => profile.name)).toEqual([renamed.name, imported.name]);
});

it('reapplies edits to concurrent background settings before acknowledging a save or closing the app', async () => {
  await render();
  await click(voice);
  const write = deferred<void>();
  rpc.mockImplementationOnce(() => write.promise);
  await act(async () => { button(save).click(); button(save).click(); });
  expect(button(save).disabled).toBe(true);
  expect(store().settings.experimentalVoice).toBe(false);
  expect(saved()).toHaveLength(1);
  const closing = flushSettingsFormSaves();
  const recentWorkspaces = [{ path: '/second', name: 'second', lastOpenedAt: 4, pinned: true }];
  await act(async () => {
    store().setSettings({ recentWorkspaces }, { preserveAgent: true });
    write.resolve();
    await closing;
  });
  expect(saved().at(-1)).toMatchObject({ recentWorkspaces, experimentalVoice: true });
  expect(store().settings).toMatchObject({ recentWorkspaces, experimentalVoice: true });
  expect(store().showSettings).toBe(false);
});

it('does not apply a failed save, dispose the agent or close the dialog, then retries the same draft', async () => {
  const destroy = vi.fn();
  useAgentStore.setState({ _agent: { destroy } as never });
  await render();
  await click(voice);
  rpc.mockRejectedValueOnce(new Error('db locked'));
  await click(save);
  expect(store().settings.experimentalVoice).toBe(false);
  expect(store().showSettings).toBe(true);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('db locked');
  expect(hasUnsavedDrafts()).toBe(true);
  expect(destroy).not.toHaveBeenCalled();
  expect(rpc).not.toHaveBeenCalledWith('set_external_access_yolo', expect.anything());
  await click(save);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(store().settings.experimentalVoice).toBe(true);
  expect(store().showSettings).toBe(false);
});

it('refuses to replace unrestored settings with defaults and explains why', async () => {
  useAgentStore.setState({ _settingsPersistable: false });
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('重新加载');
  expect(button(save).disabled).toBe(true);
  await expect(store().saveSettingsDraft({ lang: 'en' })).rejects.toThrow('重新加载');
  expect(saved()).toEqual([]);
  expect(store().settings.lang).toBe('zh-CN');
});

it('reloads the saved settings into a read-only form without reopening a recent workspace', async () => {
  useAgentStore.setState({ _settingsPersistable: false, workspacePath: '/active' });
  const result = deferred<{ settingsJson: string; revision: string }>();
  rpc.mockImplementation(async cmd => cmd === 'load_app_settings' ? result.promise
    : cmd === 'load_archived_sessions' ? { sessionsJson: '[]' } : null);
  await render();
  const retry = [...container.querySelectorAll('button')].find(node => node.textContent === '重试');
  expect(container.querySelector('fieldset')?.disabled).toBe(true);
  expect(retry).toBe(document.activeElement);
  await act(async () => { retry!.click(); retry!.click(); });
  expect(rpc.mock.calls.filter(([cmd]) => cmd === 'load_app_settings')).toHaveLength(1);
  expect(button(save).disabled).toBe(true);
  await act(async () => result.resolve({
    revision: '8',
    settingsJson: JSON.stringify({
      experimentalVoice: true,
      recentWorkspaces: [{ path: '/different', name: 'different', lastOpenedAt: 2, pinned: false }],
    }),
  }));
  expect(store().workspacePath).toBe('/active');
  expect(rpc.mock.calls.map(([cmd]) => cmd)).not.toContain('load_sessions');
  expect(container.querySelector<HTMLInputElement>(voice)?.checked).toBe(true);
  expect(container.querySelector('fieldset')?.disabled).toBe(false);
  expect(button(save).disabled).toBe(false);
  await click(save);
  expect(saved()).toEqual([]);
});

it('does not write a permission draft that was reverted before saving', async () => {
  await render('app');
  expect(hasUnsavedDrafts()).toBe(false);
  await click(network);
  expect(hasUnsavedDrafts()).toBe(true);
  await click(network);
  expect(hasUnsavedDrafts()).toBe(false);
  await click(save);
  expect(appSaves()).toEqual([]);
  expect(saved()).toEqual([]);
});

it('applies permission changes only after IPC success, leaves the draft editable on failure and avoids stale reloads', async () => {
  const reload = vi.spyOn(useAppRuntimeStore.getState(), 'reloadApp');
  useAppRuntimeStore.setState({ openedAppId: 'demo' });
  await render('app');
  await click(network);
  const write = deferred<void>();
  rpc.mockImplementationOnce(() => write.promise);
  await click(save);
  expect(permissions().appSettings).toEqual(initial);
  expect(reload).not.toHaveBeenCalled();
  await act(async () => { write.reject(new Error('permission write failed')); });
  expect(permissions().appSettings).toEqual(initial);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('permission write failed');
  expect(button(network).getAttribute('aria-checked')).toBe('true');
  expect(store().showSettings).toBe(true);
  rpc.mockImplementationOnce(async () => { beginAppWorkspace(); });
  await click(save);
  expect(permissions().appSettings?.defaultNetwork).toBe(true);
  expect(hasUnsavedDrafts()).toBe(false);
  expect(appSaves()).toHaveLength(2);
  expect(saved()).toEqual([]);
  expect(reload).not.toHaveBeenCalled();
  expect(store().showSettings).toBe(false);
});

it('explains partial success and retries only the failed part of a combined save', async () => {
  await render();
  await click(voice);
  await click('.grid-cols-9 > button:last-child');
  await click(network);
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'save_app_settings') throw new Error('disk full');
  });
  await click(save);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('应用权限已保存');
  expect(permissions().appSettings?.defaultNetwork).toBe(true);
  expect(store().settings.experimentalVoice).toBe(false);
  rpc.mockResolvedValue(null);
  await click(save);
  expect(appSaves()).toHaveLength(1);
  expect(saved()).toHaveLength(2);
  expect(store().settings.experimentalVoice).toBe(true);
});

it('ignores a permission read from a closed dialog and rejects malformed permissions', async () => {
  const read = deferred<unknown>();
  rpc.mockImplementationOnce(() => read.promise);
  await render('app');
  await act(async () => { root.render(null); });
  rpc.mockResolvedValueOnce({ defaultLocal: 'write', defaultNetwork: true });
  await render('app');
  await act(async () => { read.resolve(initial); });
  expect(permissions().appSettings).toBeNull();
  expect(container.textContent).toContain('加载设置失败');
  expect(button('button[title="重置当前分页为默认"]').disabled).toBe(true);
  await click(save);
  expect(appSaves()).toEqual([]);
});

it('resetting model roles retains custom profiles, credentials and model-specific context limits', async () => {
  const extra = {
    ...store().settings.modelProfiles[0]!, id: 'custom-profile', name: 'My profile',
    apiKey: 'test-only-fixture', maxContextTokens: 123_000,
  };
  const modelProfiles = [...store().settings.modelProfiles, extra];
  useAgentStore.setState({ settings: normalizeSettings({ modelProfiles, primaryProfileId: extra.id, maxToolRounds: 3 }) });
  await render('llm');
  await click('button[title="重置当前分页为默认"]');
  await click(save);
  expect(saved()[0]?.modelProfiles.find((profile) => profile.id === extra.id)).toMatchObject({
    apiKey: extra.apiKey, maxContextTokens: extra.maxContextTokens,
  });
  expect(store().settings.primaryProfileId).not.toBe(extra.id);
  expect(store().settings.maxContextTokens).toBe(modelProfiles[0]!.maxContextTokens);
});

async function conflictingSettings(latest: Settings) {
  rpc.mockResolvedValueOnce({ settingsJson: JSON.stringify(store().settings), revision: '1' });
  useAgentStore.setState({ workspacePath: '/active', settings: normalizeSettings((await loadAppSettings())!) });
  rpc.mockImplementation(async (command, args) => {
    if (command === 'load_archived_sessions') return { sessionsJson: '[]' };
    if (command === 'load_app_settings') return { settingsJson: JSON.stringify(latest), revision: '2' };
    if (command !== 'save_app_settings') return;
    if ((args as { expectedRevision?: string }).expectedRevision !== '2') throw new Error('settings-revision-conflict');
    return { revision: '3' };
  });
}

it('retains unsaved changes after a failed reload and merges other edits without opening another project', async () => {
  const latest = normalizeSettings({
    recentWorkspaces: [{ path: '/other', name: 'other', pinned: false, lastOpenedAt: 1 }],
    modelProfiles: store().settings.modelProfiles.map(p => ({ ...p, apiKey: 'fixture-only' })),
  });
  await conflictingSettings(latest);
  await render();
  await click(voice);
  await click(save);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('其他窗口');
  rpc.mockRejectedValueOnce(new Error('read failed'));
  await click('button[aria-label="合并最新设置"]');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('read failed');
  expect(container.querySelector<HTMLInputElement>(voice)?.checked).toBe(true);
  await click('button[aria-label="合并最新设置"]');
  expect(store().workspacePath).toBe('/active');
  expect(store().settings.experimentalVoice).toBe(false);
  expect(saved()).toHaveLength(1);
  expect(button(save).disabled).toBe(false);
  await click(save);
  expect(saved()[1]).toMatchObject({
    experimentalVoice: true, recentWorkspaces: latest.recentWorkspaces, apiKey: 'fixture-only',
  });
  expect(store().showSettings).toBe(false);
});

it.each(['保留我的冲突项', '采用其他窗口的冲突项'])('resolves a background conflict explicitly (%s) without exposing credentials', async choice => {
  const withKey = (apiKey: string) => normalizeSettings({
    modelProfiles: store().settings.modelProfiles.map(p => ({ ...p, apiKey })),
  });
  const latest = { ...withKey('other-fixture'), maxToolRounds: 19 };
  await conflictingSettings(latest);
  const current = withKey('my-fixture');
  useAgentStore.setState({ settings: current });
  await expect(queueAppSettingsSave(current)).rejects.toThrow();
  await render();
  await click(voice);
  await click('button[aria-label="合并最新设置"]');
  expect(container.textContent).toContain('模型配置');
  expect(container.textContent).not.toMatch(/my-fixture|other-fixture/);
  expect(button(save).disabled).toBe(true);
  await click(`button[aria-label="${choice}"]`);
  expect(saved()).toHaveLength(1);
  await click(save);
  const key = choice === '保留我的冲突项' ? 'my-fixture' : 'other-fixture';
  expect(saved()[1]).toMatchObject({ experimentalVoice: true, maxToolRounds: 19, apiKey: key });
  expect(saved()[1]?.modelProfiles.every(p => p.apiKey === key)).toBe(true);
});

it('adopts a persisted MCP shutdown during recovery without running or persisting a draft', async () => {
  const initial = store().settings;
  const enabled = { ...initial.mcp, enabled: true };
  useAgentStore.setState({ settings: { ...initial, mcp: enabled } });
  await conflictingSettings({ ...initial, mcp: { ...enabled, enabled: false } });
  await render();
  await click(voice);
  await click(save);
  await click('button[aria-label="合并最新设置"]');
  const calls = rpc.mock.calls.filter(([command]) => command.startsWith('mcp_'));
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject(['mcp_update_settings', { settings: { enabled: false } }]);
  expect(store().settings.experimentalVoice).toBe(false);
  expect(saved()).toHaveLength(1);
});

it.each([true, false])('deleting a profile never reassigns its roles to an unrelated first model (active %s)', async enabled => {
  const template = store().settings.modelProfiles[2]!;
  const settings = normalizeSettings({
    lang: 'en', primaryProfileId: 'main', fastProfileId: 'old', mentorProfileId: 'old',
    fastModelEnabled: enabled, mentorEnabled: enabled,
    modelProfiles: ['unrelated', 'main', 'old'].map(id => ({
      ...template, id, name: id, baseURL: 'https://' + id + '.invalid/v1', apiKey: id,
    })),
  });
  useAgentStore.setState({ settings });
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  vi.stubGlobal('confirm', confirm);
  await render('llm');
  const remove = 'button[aria-label="Delete Profile · old"]';
  await click(remove);
  expect(button(remove)).toBeTruthy();
  if (enabled) {
    expect(confirm.mock.calls[0]?.[0]).toContain('Fast Model');
    expect(confirm.mock.calls[0]?.[0]).toContain('Mentor Model');
  }
  await click(remove);
  expect(container.querySelector(remove)).toBeNull();
  expect(saved()).toHaveLength(0);
  await click('button[title^="Save the current settings"]');
  expect(saved()[0]).toMatchObject({
    primaryProfileId: 'main', fastProfileId: 'main', mentorProfileId: 'main',
    fastModelEnabled: false, mentorEnabled: false, apiKey: 'main',
  });
  expect(saved()[0]?.modelProfiles.map(p => p.id)).toEqual(['unrelated', 'main']);
});

it('keeps a newer restriction from another window when saving unrelated permission defaults', async () => {
  const latest = { ...initial, appOverrides: { 'second::read': { local: 'none', network: false } } };
  const merged = { ...latest, defaultNetwork: true };
  await render('app');
  await click(network);
  rpc.mockResolvedValueOnce(latest);
  await click(save);
  expect(appSaves().map(([, args]) => args)).toEqual([
    { settings: { expected: initial, desired: { ...initial, defaultNetwork: true } } },
    { settings: { expected: latest, desired: merged } },
  ]);
  expect(permissions().appSettings).toEqual(merged);
  expect(store().showSettings).toBe(false);
});

it.each([true, false])('asks before replacing the same application permission (keep mine %s)', async mine => {
  const latest = { ...initial, defaultLocal: 'none', appOverrides: { 'other::app': { local: 'none', network: false } } };
  await render();
  await click(voice);
  await click('.grid-cols-9 > button:last-child');
  await click(network);
  rpc.mockResolvedValueOnce(latest);
  await click(save);
  expect(appSaves()).toHaveLength(1);
  expect(saved()).toEqual([]);
  expect(permissions().appSettings).toEqual(latest);
  expect(store().showSettings).toBe(true);
  expect(button(save).disabled).toBe(true);
  expect(container.querySelector('[data-settings-conflict]')?.textContent).toContain('应用权限');
  await click(mine ? 'button[aria-label="保留我的冲突项"]' : 'button[aria-label="采用其他窗口的冲突项"]');
  expect(appSaves()).toHaveLength(1);
  expect(button(network).getAttribute('aria-checked')).toBe(String(mine));
  await click(save);
  expect(appSaves()).toHaveLength(mine ? 2 : 1);
  expect(permissions().appSettings).toEqual(mine
    ? { ...latest, defaultLocal: 'read', defaultNetwork: true }
    : latest);
  expect(saved()).toHaveLength(1);
  expect(store().settings.experimentalVoice).toBe(true);
  expect(store().showSettings).toBe(false);
});
