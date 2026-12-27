import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { beginAppWorkspace, withAppLaunch } from '../papr/appWorkspaceLifecycle';
import { clearAppPosters, flushPendingAppEvents, postAppEvent, registerAppPoster } from '../papr/appChannelHub';
import { restoreWorkspaceApps } from '../restoreWorkspaceApps';
import { useAgentStore } from '../store/agentStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { APP_LOCK_WARNING, APP_REFRESH_WARNING, type AppInstallScope, type PaprAppListing } from '../utils/marketAppTypes';
import { installMarketApp, uninstallMarketApp } from './marketAppInstall';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const runtime = useAppRuntimeStore.getState;
const workspacePath = '/ws';
const appId = 'demo';
const listing: PaprAppListing = {
  id: appId, name: appId, title: 'New', description: '', version: '2', kind: 'app',
  tags: [], directory: 'apps/demo', files: ['index.html'],
};
const local = {
  app_id: appId, appDir: '/ws/.CodePapr/apps/demo', scope: 'workspace', title: 'New',
  manifest_json: '{"spec":"papr/0.1","name":"New"}', command: 'node', port: 3030,
};
const global = { ...local, appDir: '/global/demo', scope: 'global', title: 'Global' };
const install = (scope: AppInstallScope = 'workspace') => installMarketApp({ listing, scope, workspacePath });
const uninstall = (scope: AppInstallScope = 'workspace') => uninstallMarketApp({ appId, scope, workspacePath });

function mount(scope: AppInstallScope = 'workspace') {
  runtime().mountApp({
    appId, scope, appDir: (scope === 'workspace' ? local : global).appDir, title: 'Old',
    html: '', filePath: 'index.html', command: 'node', port: 3030,
  });
  runtime().setAppRunning(appId, 41, 'http://localhost:3030/');
}

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  beginAppWorkspace();
  useAgentStore.setState({ workspacePath });
  runtime().clearApps();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true, text: async () => url.endsWith('manifest.json') ? local.manifest_json : '<html/>',
  })));
  rpc.mockReset();
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_install_app_files') return local.appDir;
    if (cmd === 'read_text_file') return { content: '' };
    if (cmd === 'scan_workspace_apps') return [local];
    return [];
  });
});

afterEach(() => { vi.unstubAllGlobals(); clearAppPosters(); });

it.each(['install', 'uninstall'])('切换同名应用来源（%s）不会把旧推送补发给另一个副本', async (action) => {
  mount(action === 'install' ? 'global' : 'workspace');
  const prior = { seq: 1, ts: 0, channel: 'old', payload: { source: 'old' } };
  expect(postAppEvent(appId, prior)).toBe(false);
  const oldPage = vi.fn();
  registerAppPoster(appId, oldPage);
  if (action === 'install') {
    expect((await install()).ok).toBe(true);
  } else {
    rpc.mockImplementation(async (cmd) => {
      if (cmd === 'stop_background_process') return { pid: 41, stopped: true };
      if (cmd === 'scan_workspace_apps') return [global];
      return [];
    });
    expect((await uninstall()).ok).toBe(true);
  }
  expect(flushPendingAppEvents(appId, vi.fn())).toBe(0);
  expect(postAppEvent(appId, { ...prior, seq: 2 })).toBe(false);
  expect(oldPage).not.toHaveBeenCalled();
});

it('已写入应用但重新扫描缺失时必须向用户报告刷新失败', async () => {
  mount('global');
  const oldPage = vi.fn();
  registerAppPoster(appId, oldPage);
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_install_app_files') return local.appDir;
    if (cmd === 'read_text_file') return { content: '' };
    return [];
  });
  const result = await install();
  expect(result.ok).toBe(true);
  expect(result.warnings).toContain(APP_REFRESH_WARNING);
  expect(runtime().apps.find((item) => item.appId === appId)).toBeUndefined();
  expect(postAppEvent(appId, { seq: 2, ts: 0, channel: 'new', payload: {} })).toBe(false);
  expect(oldPage).not.toHaveBeenCalled();
});

it('同目录升级后清掉已由宿主停止的后端，不继承旧的 PID 或 URL', async () => {
  mount();
  expect((await install()).ok).toBe(true);
  expect(runtime().apps[0]?.title).toBe('New');
  expect(runtime().apps[0]?.pid).toBeUndefined();
  expect(runtime().apps[0]?.url).toBeUndefined();
});

it('后端已停但卸载被占用文件阻止时，保留应用并清掉运行状态', async () => {
  mount();
  postAppEvent(appId, { seq: 1, ts: 0, channel: 'items', payload: {} });
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'stop_background_process') return { pid: 41, stopped: true };
    if (cmd === 'papr_uninstall_app') throw new Error('locked');
    return null;
  });
  expect(await uninstall()).toMatchObject({ ok: false, error: 'locked' });
  expect(runtime().apps[0]?.title).toBe('Old');
  expect(runtime().apps[0]?.pid).toBeUndefined();
  expect(flushPendingAppEvents(appId, vi.fn())).toBe(1);
  expect(rpc).toHaveBeenCalledWith('unregister_app_backend_port', { appId });
});

it('安装项目副本不继承全局 PID，卸载后只重新连接当时受管的全局目录进程', async () => {
  mount('global');
  expect((await install()).ok).toBe(true);
  expect(runtime().apps[0]?.pid).toBeUndefined();
  expect(runtime().apps[0]?.scope).toBe('workspace');
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'scan_workspace_apps') return [global];
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
    if (cmd === 'list_background_processes') return [
      { appDir: null, pid: 44, previewUrl: 'http://localhost:3030/' },
      { appDir: global.appDir, pid: 54, previewUrl: 'http://localhost:32001/' },
    ];
    return {};
  });
  expect((await uninstall()).ok).toBe(true);
  expect(runtime().apps[0]).toMatchObject({ scope: 'global', pid: 54, url: 'http://localhost:32001/' });
  expect(rpc).toHaveBeenCalledWith('register_app_backend_port', { appId, port: 32001 });
  expect(rpc).not.toHaveBeenCalledWith('stop_background_process', expect.anything());
});

it('更新被遮盖的全局副本不占用项目的版本锁，也不重挂正在运行的项目副本', async () => {
  mount();
  const previous = runtime().apps[0];
  const active = vi.fn();
  registerAppPoster(appId, active);
  expect((await install('global')).ok).toBe(true);
  expect(runtime().apps[0]).toBe(previous);
  expect(postAppEvent(appId, { seq: 1, ts: 0, channel: 'items', payload: {} })).toBe(true);
  expect(active).toHaveBeenCalledTimes(1);
  expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
  expect(rpc).not.toHaveBeenCalledWith('unregister_app_backend_port', expect.anything());
});

it('项目扫描还没有挂载时，更新隐藏的全局副本也不能覆盖可见条目', async () => {
  const waiting = gate<unknown[]>();
  rpc.mockImplementationOnce(() => waiting.promise);
  const restoring = restoreWorkspaceApps(workspacePath, runtime().mountApp);
  expect((await install('global')).ok).toBe(true);
  waiting.resolve([local]);
  await restoring;
  expect(runtime().apps[0]).toMatchObject({ appId, scope: 'workspace' });
  expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
});

it.each([
  { content: '{"version":1,"apps":{}}', truncatedByBytes: true },
  { content: '{"version":1,"apps":{}}', locationLine: 1 },
  { content: '{"version":1,"apps":{' },
])('版本锁不完整时不把其它应用的记录当空文件覆盖', async (result) => {
  const base = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (cmd, args) => cmd === 'read_text_file' ? result : base(cmd, args));
  const installed = await install();
  expect(installed.ok).toBe(true);
  expect(installed.warnings?.length).toBeGreaterThan(0);
  expect(rpc).not.toHaveBeenCalledWith('write_text_file', expect.anything());
});

it.each(['install', 'uninstall', 'same app'])('安装记录遇到跨窗口修改时只合并不相交的应用 %s', async action => {
  const record = (listingId: string, version: string) => ({
    listingId, version, scope: 'workspace', files: {}, source: 'fixture', installedAt: 1,
  });
  const apps = action === 'install' ? {} : { demo: record('demo', '1') };
  const original = action === 'install' ? null : JSON.stringify({ version: 1, apps }) + '\r\n';
  const concurrent = action === 'same app' ? { demo: record('demo', '3') } : { ...apps, other: record('other', '4') };
  const newer = JSON.stringify({ version: 1, apps: concurrent });
  const attempts: string[] = [];
  let disk: string | null = original;
  const base = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'read_text_file') {
      if (disk === null) throw new Error('No such file (os error 2)');
      return { content: disk };
    }
    if (cmd === 'write_text_file') {
      const { content, expectedOriginal } = args as { content: string; expectedOriginal?: { content: string | null } };
      if (!attempts.length) disk = newer;
      attempts.push(content);
      if (expectedOriginal && expectedOriginal.content !== disk) throw new Error('FILE_WRITE_CONFLICT');
      disk = content;
      return {};
    }
    return base(cmd, args);
  });
  const result = await (action === 'uninstall' ? uninstall() : install());
  expect(result.ok).toBe(true);
  if (action === 'same app') {
    expect(disk).toBe(newer);
    expect(result.warnings).toContain(APP_LOCK_WARNING);
    expect(attempts).toHaveLength(1);
  } else {
    const stored = JSON.parse(disk!).apps;
    expect(stored.other).toEqual(record('other', '4'));
    expect(stored.demo?.version).toBe(action === 'install' ? '2' : undefined);
    expect(result.warnings ?? []).not.toContain(APP_LOCK_WARNING);
    expect(attempts).toHaveLength(2);
  }
});

it('目录安装、项目锁和挂载都完成后才执行同一应用的卸载', async () => {
  const writing = gate<void>();
  const base = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'write_text_file') return writing.promise;
    return base(cmd, args);
  });
  const installing = install();
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('write_text_file', expect.anything()));
  const removing = uninstall();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const removedEarly = rpc.mock.calls.some(([cmd]) => cmd === 'papr_uninstall_app');
  writing.resolve();
  await Promise.all([installing, removing]);
  expect(removedEarly).toBe(false);
  const calls = rpc.mock.calls.map(([cmd]) => cmd);
  expect(calls.indexOf('papr_uninstall_app')).toBeGreaterThan(calls.indexOf('register_app_workspace'));
});

it('用户开始卸载后，先前未完成的下载不能再提交安装', async () => {
  const waiting = gate<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => waiting.promise);
  const installing = install();
  expect((await uninstall()).ok).toBe(true);
  waiting.resolve(new Response(local.manifest_json));
  expect((await installing).ok).toBe(false);
  expect(rpc).not.toHaveBeenCalledWith('papr_install_app_files', expect.anything());
});

it('旧的启动扫描不能在升级后重新挂回旧清单', async () => {
  const waiting = gate<unknown[]>();
  rpc.mockImplementationOnce(() => waiting.promise);
  const restoring = restoreWorkspaceApps(workspacePath, runtime().mountApp);
  expect((await install()).ok).toBe(true);
  waiting.resolve([{ ...local, title: 'Pre-update', manifest_json: '{"name":"Pre-update"}' }]);
  await restoring;
  expect(runtime().apps[0]?.title).toBe('New');
  expect(rpc).not.toHaveBeenCalledWith('register_app_workspace', expect.objectContaining({
    manifestJson: '{"name":"Pre-update"}',
  }));
});

it('更新时中止仍在启动的旧应用，不能回写旧进程', async () => {
  mount();
  const waiting = gate<void>();
  const launching = withAppLaunch(appId, undefined, async (_signal, onSpawn) => {
    onSpawn(88, { workspacePath, startedAt: 700 });
    await waiting.promise;
  });
  expect((await install()).ok).toBe(true);
  waiting.resolve();
  await expect(launching).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({ pid: 88, workspacePath, startedAt: 700 }));
});
