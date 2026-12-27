import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { flushAppSettingsSaves } from '../utils/appSettingsStorage';
import { useAgentStore } from './agentStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const get = useAgentStore.getState;
const rpc = vi.mocked(invoke);
const checkpointError = 'checkpoint 记录保存失败：fixture';
const blocked = '设置加载失败，更改将不会被保存到磁盘';

beforeEach(() => {
  rpc.mockReset().mockResolvedValue(null);
  useAgentStore.setState({
    ...useAgentStore.getInitialState(), workspacePath: '/fixture', settingsLoaded: true, _settingsPersistable: true,
  });
});

afterEach(async () => {
  await flushAppSettingsSaves();
});

function pauseSave() {
  let release!: () => void;
  const pending = new Promise<void>(done => { release = done; });
  rpc.mockImplementation(async command => {
    if (command === 'save_app_settings') return pending;
    if (command === 'load_app_settings') throw new Error('fixture unavailable');
    return null;
  });
  get().setSettings({ lang: 'en' });
  return async () => {
    release();
    await flushAppSettingsSaves();
  };
}

it('keeps a checkpoint save failure when a settings write finishes', async () => {
  const finishSave = pauseSave();
  get().setPersistenceError(checkpointError);
  await finishSave();
  expect(get()._persistenceError).toBe(checkpointError);
  get().closeWorkspace();
  expect(get()._persistenceError).toBeNull();
});

it('clears only settings write warnings after a draft save, including across a workspace switch', async () => {
  rpc.mockImplementation(async command => {
    if (command === 'save_app_settings') throw new Error('temporary failure');
    return null;
  });
  get().setSettings({ lang: 'en' });
  expect(await flushAppSettingsSaves()).toBe(false);
  get().setWorkspacePath('/another');
  expect(get()._persistenceError).toContain('temporary failure');
  rpc.mockResolvedValue(null);
  await get().saveSettingsDraft({ lang: 'zh-CN' });
  expect(get()._persistenceError).toBeNull();
  get().setPersistenceError(checkpointError);
  await get().saveSettingsDraft({ lang: 'zh-TW' });
  expect(get()._persistenceError).toBe(checkpointError);
});

it('keeps a new settings write protection warning after an earlier successful write', async () => {
  const finishSave = pauseSave();
  await get().loadSettings();
  get().setSettings({ lang: 'zh-CN' });
  expect(get()._persistenceError).toBe(blocked);
  await finishSave();
  expect(get()._settingsPersistable).toBe(false);
  expect(rpc.mock.calls.filter(([cmd]) => cmd === 'save_app_settings')).toHaveLength(1);
  expect(get()._persistenceError).toBe(blocked);
});

it('keeps a global settings read failure visible across workspace closure until a reload succeeds', async () => {
  rpc.mockRejectedValueOnce(new Error('fixture unavailable'));
  await get().loadSettings();
  get().setSettings({ lang: 'zh-CN' });
  expect(get()._persistenceError).toBe(blocked);
  get().closeWorkspace();
  expect(get()._persistenceError).toBe(blocked);
  rpc.mockResolvedValueOnce({ settingsJson: null });
  await get().loadSettings();
  expect(get()._settingsPersistable).toBe(true);
  expect(get()._persistenceError).toBeNull();
});

it('times out a stalled startup read without writing defaults or accepting a stale revision on retry', async () => {
  vi.useFakeTimers();
  try {
    useAgentStore.setState(useAgentStore.getInitialState());
    let release!: (value: unknown) => void;
    rpc.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const startup = get().loadSettings();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(get().settingsLoaded).toBe(true);
    expect(get()._settingsPersistable).toBe(false);
    await startup;
    get().setSettings({ lang: 'zh-TW' });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('load_app_settings');

    rpc.mockResolvedValueOnce({ settingsJson: '{"lang":"en"}', revision: '8' });
    await get().loadSettings({ restoreWorkspace: false });
    release({ settingsJson: '{"lang":"zh-CN"}', revision: '7' });
    await vi.advanceTimersByTimeAsync(0);
    expect(get().settings.lang).toBe('en');
    expect(get()._settingsPersistable).toBe(true);
    rpc.mockResolvedValueOnce({ revision: '9' });
    await get().saveSettingsDraft({ lang: 'zh-TW' });
    expect(rpc).toHaveBeenCalledWith('save_app_settings', expect.objectContaining({ expectedRevision: '8' }));
  } finally {
    vi.useRealTimers();
  }
});
