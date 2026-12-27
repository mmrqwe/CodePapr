// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { syncRunningBackendsToAccess } from '../tools/appBackendLaunch';
import { beginAppWorkspace, replaceVisibleApp } from './appWorkspaceLifecycle';
import { usePermissionStore } from './permissionStore';
import { watchPermissionChanges } from './watchPermissionChanges';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../tools/appBackendLaunch', () => ({ syncRunningBackendsToAccess: vi.fn() }));

const initial = { defaultLocal: 'write' as const, defaultNetwork: true, appOverrides: {} };
const limited = { ...initial, appOverrides: { '/work::one': { local: 'read' as const, network: false } } };
const rpc = vi.mocked(invoke);
const sync = vi.mocked(syncRunningBackendsToAccess);
const apps = useAppRuntimeStore.getState;
const permissions = usePermissionStore.getState;
const focus = () => window.dispatchEvent(new Event('focus'));
let owner: AbortController;

beforeEach(() => {
  owner = beginAppWorkspace();
  apps().clearApps();
  permissions().clearAll();
  for (const appId of ['one', 'two']) {
    apps().mountApp({ appId, title: appId, html: '', filePath: appId + '.html' });
  }
  useAppRuntimeStore.setState({ reloadApp: vi.fn() });
  rpc.mockReset();
  sync.mockReset().mockResolvedValue({ stoppedOnly: [], restarted: [] });
  watchPermissionChanges('/work', owner.signal);
});

afterEach(() => {
  owner.abort();
  useAppRuntimeStore.setState(useAppRuntimeStore.getInitialState(), true);
  permissions().clearAll();
});

it('refreshes on focus only after use and restarts just the affected view', async () => {
  focus();
  expect(rpc).not.toHaveBeenCalled();
  permissions().setAppSettings(initial);
  rpc.mockResolvedValue(limited);
  focus();
  await vi.waitFor(() => expect(apps().reloadApp).toHaveBeenCalledExactlyOnceWith('one'));
  expect(sync).toHaveBeenCalledExactlyOnceWith(initial, limited, '/work');
  expect(permissions().appSettings).toEqual(limited);
  focus();
  await Promise.resolve();
  expect(rpc).toHaveBeenCalledTimes(2);
  expect(sync).toHaveBeenCalledOnce();
  permissions().setAppSettings({ ...limited, appOverrides: { ...limited.appOverrides, 'other::one': limited.appOverrides['/work::one'] } });
  expect(sync).toHaveBeenCalledOnce();
});

it('ignores reads superseded by a local save and reads that arrive after switching projects', async () => {
  permissions().setAppSettings(initial);
  const pending = vi.fn();
  rpc.mockImplementation(() => new Promise(resolve => pending.mockImplementationOnce(resolve)));
  focus();
  permissions().setAppSettings(limited);
  pending(initial);
  await Promise.resolve();
  expect(permissions().appSettings).toBe(limited);
  focus();
  owner.abort();
  permissions().clearAll();
  pending(initial);
  await Promise.resolve();
  expect(permissions().appSettings).toBeNull();
  focus();
  expect(rpc).toHaveBeenCalledTimes(2);
});

it.each(['replaced', 'closed'])('does not reload a view that was %s before backend sync finished', async event => {
  permissions().setAppSettings(initial);
  let finish!: () => void;
  sync.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ stoppedOnly: [], restarted: [] });
  }));
  permissions().setAppSettings(limited);
  if (event === 'replaced') await replaceVisibleApp('one', async () => {});
  else owner.abort();
  finish();
  await Promise.resolve();
  expect(apps().reloadApp).not.toHaveBeenCalled();
});
