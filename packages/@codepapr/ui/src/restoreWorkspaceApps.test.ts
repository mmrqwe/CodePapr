import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePermissionStore } from './papr/permissionStore';
import { beginAppWorkspace } from './papr/appWorkspaceLifecycle';

const { invokeMock, loadPluginUiMock, savePluginUiMock, workspaceRef } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  loadPluginUiMock: vi.fn(),
  savePluginUiMock: vi.fn(),
  workspaceRef: { path: '/ws' },
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));

vi.mock('./store/agentStore', () => ({
  useAgentStore: { getState: () => ({ workspacePath: workspaceRef.path }) },
}));

vi.mock('./papr/pluginUiStorage', async (importOriginal) => {
  const original = await importOriginal<typeof import('./papr/pluginUiStorage')>();
  return {
    ...original,
    loadPluginUi: loadPluginUiMock,
    queueSavePluginUi: savePluginUiMock,
  };
});

const { useAppRuntimeStore } = await import('./store/appRuntimeStore');
const { restoreWorkspaceApps, switchWorkspaceApps } = await import('./restoreWorkspaceApps');

type Discovered = {
  app_id: string;
  title: string;
  html: string;
  manifest_json: string | null;
  command: string | null;
  args: string[] | null;
  port: number | null;
  icon: string | null;
  scope?: 'workspace' | 'global';
};

function discoveredApp(
  appId: string,
  manifest: Record<string, unknown>,
  scope: 'global' | 'workspace' = 'global',
): Discovered {
  return {
    app_id: appId,
    title: appId,
    html: '',
    manifest_json: JSON.stringify(manifest),
    command: null,
    args: null,
    port: null,
    icon: null,
    scope,
  };
}

function mountRecorder() {
  const mounted: string[] = [];
  const mountApp = (app: {
    appId: string;
    title: string;
    icon?: string;
    html: string;
    filePath: string;
    manifestJson?: string;
    command?: string;
    args?: string[];
    port?: number;
    scope?: 'workspace' | 'global';
  }, opts?: { silent?: boolean }) => {
    mounted.push(app.appId);
    useAppRuntimeStore.getState().mountApp(app, opts);
  };
  return { mounted, mountApp };
}

function stubInvoke(discovered: Discovered[]): void {
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === 'scan_workspace_apps') return discovered;
    if (cmd === 'list_background_processes') return [];
    return null;
  });
}

const weatherHud = discoveredApp('weather-hud', { spec: 'papr/0.1', name: '天气小组件', kind: 'plugin' });
const explicitTicker = discoveredApp('ticker', {
  spec: 'papr/0.1',
  name: 'Ticker',
  kind: 'plugin',
  lifecycle: { autostart: true, show: 'always' },
});
const plainApp = discoveredApp('dash', { spec: 'papr/0.1', name: 'Dash', kind: 'app' });

describe('restoreWorkspaceApps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    beginAppWorkspace();
    usePermissionStore.getState().clearAll();
    workspaceRef.path = '/ws';
    loadPluginUiMock.mockResolvedValue({ chrome: {} });
    savePluginUiMock.mockResolvedValue(undefined);
    useAppRuntimeStore.setState({
      apps: [],
      activeAppId: null,
      openedAppId: null,
      pinnedPluginIds: [],
      overlayLayouts: {},
      pluginChrome: {},
    });
  });

  it('does not auto-open any plugin in a fresh project, even with explicit autostart/show:always', async () => {
    stubInvoke([weatherHud, explicitTicker, plainApp]);
    const { mounted, mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(mounted).toEqual(['weather-hud', 'ticker', 'dash']);
    expect(invokeMock).toHaveBeenCalledWith('register_app_workspace', {
      appId: 'weather-hud', workspacePath: '/ws', manifestJson: weatherHud.manifest_json,
    });
    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual([]);
    expect(savePluginUiMock).not.toHaveBeenCalled();
    // 未记录的插件仍被挂载并注册为启用态（后台可见性不变，只是不弹 overlay）
    expect(useAppRuntimeStore.getState().pluginChrome['weather-hud']).toMatchObject({
      enabled: true,
      visible: false,
    });
  });

  it('re-pins plugins whose persisted chrome has visible=true', async () => {
    stubInvoke([weatherHud, explicitTicker]);
    loadPluginUiMock.mockResolvedValue({
      chrome: {
        'weather-hud': { enabled: true, visible: true, x: 10, y: 10 },
        ticker: { enabled: true, visible: false },
      },
    });
    const { mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual(['weather-hud']);
    expect(savePluginUiMock).not.toHaveBeenCalled();
  });

  it('keeps disabled plugins disabled and unpinned', async () => {
    stubInvoke([weatherHud]);
    loadPluginUiMock.mockResolvedValue({
      chrome: { 'weather-hud': { enabled: false, visible: false } },
    });
    const { mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual([]);
    expect(useAppRuntimeStore.getState().pluginChrome['weather-hud']).toMatchObject({
      enabled: false,
      visible: false,
    });
  });

  it('never pins regular (non-plugin) apps', async () => {
    stubInvoke([plainApp]);
    const { mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual([]);
    expect(useAppRuntimeStore.getState().pluginChrome).toEqual({});
  });

  it('aborts when the workspace changed while scanning', async () => {
    stubInvoke([weatherHud]);
    loadPluginUiMock.mockImplementation(async () => {
      workspaceRef.path = '/other';
      return { chrome: {} };
    });
    const { mounted, mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(mounted).toEqual([]);
    expect(useAppRuntimeStore.getState().pinnedPluginIds).toEqual([]);
  });

  it('does not mount a stale registration and releases the native app mapping', async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'scan_workspace_apps') return [weatherHud];
      if (cmd === 'register_app_workspace') workspaceRef.path = '/other';
      return [];
    });
    const { mounted, mountApp } = mountRecorder();
    await restoreWorkspaceApps('/ws', mountApp);
    expect(mounted).toEqual([]);
    expect(invokeMock).toHaveBeenCalledWith('unregister_app_workspace', { appId: 'weather-hud' });
  });

  it('waits for teardown of the same app id before registering it in the next workspace', async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const events: string[] = [];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'scan_workspace_apps') return [plainApp];
      if (cmd === 'unregister_app_workspace') {
        await pending;
        events.push('released');
      }
      if (cmd === 'register_app_workspace') events.push('registered');
      return [];
    });
    useAppRuntimeStore.getState().mountApp({ appId: 'dash', title: 'old', html: '', filePath: 'old' });
    const cancel = switchWorkspaceApps('/ws');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useAppRuntimeStore.getState().apps).toEqual([]);
    release();
    await vi.waitFor(() => expect(useAppRuntimeStore.getState().apps[0]?.title).toBe('dash'));
    expect(events).toEqual(['released', 'registered']);
    cancel();
  });

  it('ignores a stale scan even if the original workspace path is current again', async () => {
    let release!: (apps: Discovered[]) => void;
    const pending = new Promise<Discovered[]>((resolve) => { release = resolve; });
    stubInvoke([plainApp]);
    invokeMock.mockImplementationOnce(() => pending);
    const first = switchWorkspaceApps('/ws');
    first();
    const second = switchWorkspaceApps('/ws');
    await vi.waitFor(() => expect(useAppRuntimeStore.getState().apps[0]?.title).toBe('dash'));
    release([weatherHud]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useAppRuntimeStore.getState().apps.map(({ appId }) => appId)).toEqual(['dash']);
    second();
  });

  it('skips a failed registration and still restores subsequent apps', async () => {
    invokeMock.mockImplementation(async (cmd: string, args: { appId?: string }) => {
      if (cmd === 'scan_workspace_apps') return [weatherHud, plainApp];
      if (cmd === 'register_app_workspace' && args.appId === 'weather-hud') throw new Error('gone');
      return [];
    });
    const { mounted, mountApp } = mountRecorder();
    await restoreWorkspaceApps('/ws', mountApp);
    expect(mounted).toEqual(['dash']);
  });

  it('reconnects only to a backend registered to the same directory', async () => {
    const appDir = '/ws/.CodePapr/apps/dash';
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'scan_workspace_apps') return [{ ...plainApp, appDir, port: 3000, command: 'node' }];
      if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
      if (cmd === 'list_background_processes') return [
        { pid: 1, appDir: '/other/.CodePapr/apps/dash', previewUrl: 'http://localhost:3000/' },
        { pid: 2, appDir, previewUrl: 'http://localhost:32000/' },
      ];
      return null;
    });
    await restoreWorkspaceApps('/ws', mountRecorder().mountApp);
    expect(useAppRuntimeStore.getState().apps[0]).toMatchObject({ appDir, pid: 2, url: 'http://localhost:32000/' });
  });

  it.each([['', '__global__'], ['/ws', '/ws']])('uses the process identity from %j even after a reload and workspace switch', async (owner, expected) => {
    workspaceRef.path = owner;
    const appDir = '/global/dash';
    const app = { ...plainApp, appDir, port: 3000, command: 'node' };
    invokeMock.mockImplementation(async (cmd: string, args?: { workspacePath?: string }) => {
      if (cmd === 'scan_workspace_apps') return args?.workspacePath === owner ? [app] : [];
      if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
      if (cmd === 'list_background_processes') {
        if (!args?.workspacePath) throw new Error('empty workspace filter');
        return [{ pid: 2, appDir, previewUrl: 'http://localhost:32000/', startedAt: 9100 }];
      }
      if (cmd === 'stop_background_process') return { pid: 2, stopped: true };
      return null;
    });
    await restoreWorkspaceApps(owner, mountRecorder().mountApp);
    const runtime = useAppRuntimeStore.getState();
    expect(runtime.apps[0]?.pid).toBe(2);
    runtime.mountApp({ ...runtime.apps[0], title: 'refreshed' });
    workspaceRef.path = '/other';
    const cancel = switchWorkspaceApps('/other');
    await Promise.resolve();
    cancel();
    expect(invokeMock).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
      pid: 2, workspacePath: expected, startedAt: 9100,
    }));
  });

  it.each(['failed', 'blocked'])('does not reauthorize old backends if loading permissions is %s', async (reason) => {
    const appDir = '/ws/.CodePapr/apps/dash';
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'scan_workspace_apps') return [{ ...plainApp, appDir, port: 3000, command: 'node' }];
      if (cmd === 'list_background_processes') return [{ pid: 41, appDir, previewUrl: 'http://localhost:32000/' }];
      if (cmd === 'papr_get_app_settings') {
        if (reason === 'failed') throw new Error('read failed');
        return {
          defaultLocal: 'read', defaultNetwork: false, appOverrides: { '/ws::dash': { local: 'none', network: false } },
        };
      }
      return null;
    });
    await restoreWorkspaceApps('/ws', mountRecorder().mountApp);
    expect(useAppRuntimeStore.getState().apps[0]?.pid).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalledWith('register_app_backend_port', expect.anything());
    expect(invokeMock).toHaveBeenCalledWith('unregister_app_backend_port', { appId: 'dash' });
  });

  it('captures plugin changes in the owning project before a synchronous switch', async () => {
    const { mountApp } = mountRecorder();
    stubInvoke([weatherHud]);
    await restoreWorkspaceApps('/ws', mountApp);
    savePluginUiMock.mockClear();
    const runtime = useAppRuntimeStore.getState();
    runtime.pinPlugin('weather-hud');
    workspaceRef.path = '/other';
    runtime.clearApps();
    await Promise.resolve();
    expect(savePluginUiMock).toHaveBeenCalledWith('/ws', {
      chrome: { 'weather-hud': expect.objectContaining({ enabled: true, visible: true }) },
    });
    expect(savePluginUiMock).toHaveBeenCalledOnce();
  });

  it('mounts restored apps silently so the workbench keeps the folder tab', async () => {
    stubInvoke([plainApp, weatherHud]);
    useAppRuntimeStore.setState({ mountSignal: 0 });
    const { mountApp } = mountRecorder();

    await restoreWorkspaceApps('/ws', mountApp);

    expect(useAppRuntimeStore.getState().apps.map((app) => app.appId)).toEqual(['dash', 'weather-hud']);
    expect(useAppRuntimeStore.getState().mountSignal).toBe(0);
  });
});
