import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { beginAppWorkspace, replaceVisibleApp } from '../papr/appWorkspaceLifecycle';
import { usePermissionStore } from '../papr/permissionStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { registerWorkspaceTools } from './workspaceTools';
import { syncRunningBackendsToAccess } from './workspaceAppTools';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const get = useAppRuntimeStore.getState;
const app = {
  appId: 'demo', title: 'old', command: 'node', args: ['server.js'], port: 8080, html: '', filePath: 'index.html',
  manifestJson: JSON.stringify({ spec: 'papr/0.1', name: 'demo', local: 'read', network: true }),
};

function changeProject() {
  beginAppWorkspace();
  get().clearApps();
  get().mountApp({ ...app, title: 'new' });
  get().setAppRunning('demo', 99, 'http://127.0.0.1:8081/');
}

function tools() {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, '/ws', undefined, undefined, { mode: 'app' });
  return registry;
}

beforeEach(() => {
  rpc.mockReset();
  usePermissionStore.getState().clearAll();
  beginAppWorkspace();
  get().clearApps();
  get().mountApp(app);
});

it('删除命令失败时保留应用，向工具报告实际错误', async () => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_delete_app') throw new Error('locked');
    return null;
  });
  await expect(tools().execute('app_delete', { appId: 'demo' })).rejects.toThrow('locked');
  expect(get().apps[0]?.title).toBe('old');
  expect(rpc).not.toHaveBeenCalledWith('unregister_app_workspace', expect.anything());
});

it.each(['app_render', 'app_publish'])('%s 不应使用磁盘已移除的清单恢复旧副本', async (tool) => {
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'read_text_file') {
      if ((args as { relativePath: string }).relativePath.endsWith('manifest.json')) throw new Error('not found');
      return { content: '<html/>' };
    }
    if (cmd === 'scan_workspace_apps') return [];
    if (cmd === 'papr_inbox_append') return { seq: 1, ts: 2 };
  });
  const args = tool === 'app_render' ? { appId: app.appId } : { appId: app.appId, channel: 'items', payload: [] };
  await expect(tools().execute(tool, args)).rejects.toThrow(/找不到.*manifest/);
  expect(rpc).not.toHaveBeenCalledWith('register_app_workspace', expect.anything());
  expect(rpc).not.toHaveBeenCalledWith('papr_inbox_append', expect.anything());
});

it('app_publish 等待读取清单时应用更新，不把按旧频道校验的数据发给后继副本', async () => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'read_text_file') {
      await replaceVisibleApp('demo', async () => {
        get().mountApp({ ...app, manifestJson: JSON.stringify({ inbox: { news: {} } }) });
      });
      return { content: JSON.stringify({ inbox: { items: {} } }) };
    }
    if (cmd === 'papr_inbox_append') return { seq: 1, ts: 2 };
  });
  await expect(tools().execute('app_publish', { appId: 'demo', channel: 'items', payload: [] })).rejects.toThrow('变更');
  expect(rpc).not.toHaveBeenCalledWith('papr_inbox_append', expect.anything());
});

it('后端已停但文件删除失败时保留应用并允许重启', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/', { workspacePath: '/ws', startedAt: 2150 });
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'stop_background_process') return { pid: 41, stopped: true };
    if (cmd === 'papr_delete_app') throw new Error('locked');
    return null;
  });
  await expect(tools().execute('app_delete', { appId: 'demo' })).rejects.toThrow('locked');
  expect(get().apps[0]?.title).toBe('old');
  expect(get().apps[0]?.pid).toBeUndefined();
  expect(get().apps[0]?.processScope).toBeUndefined();
  expect(rpc).toHaveBeenCalledWith('unregister_app_backend_port', { appId: 'demo' });
});

it('停止操作等待宿主时重挂了同 PID 的新进程，不可清除新端口和状态', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/', { workspacePath: '/ws', startedAt: 2150 });
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'stop_background_process') {
      get().setAppRunning('demo', 41, 'http://127.0.0.1:8090/', { workspacePath: '/ws', startedAt: 2160 });
      return { pid: 41, stopped: true };
    }
    return null;
  });
  await expect(tools().execute('app_stop', { appId: 'demo' })).rejects.toThrow('变更');
  expect(get().apps[0]).toMatchObject({ pid: 41, url: 'http://127.0.0.1:8090/' });
  expect(rpc).not.toHaveBeenCalledWith('unregister_app_backend_port', expect.anything());
});

it('无工作区时全局应用收窄权限，同样停止后端', async () => {
  get().mountApp({ ...app, scope: 'global' });
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/', { workspacePath: '__global__', startedAt: 2150 });
  rpc.mockResolvedValue({ stopped: true });
  const prev = { defaultLocal: 'none' as const, defaultNetwork: false, appOverrides: {} };
  const next = { ...prev, appOverrides: { '::demo': { local: 'none' as const, network: false } } };
  expect(await syncRunningBackendsToAccess(prev, next, '')).toEqual({ restarted: [], stoppedOnly: ['demo'] });
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
    pid: 41, startedAt: 2150, workspacePath: '__global__',
  }));
  expect(get().apps[0]?.pid).toBeUndefined();
});

it('应用列表和停止操作按同一规范目录找回进程，跳过抢占清单端口的普通命令', async () => {
  const appDir = '/ws/.CodePapr/apps/demo';
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'scan_workspace_apps') return [{ app_id: 'demo', appDir }];
    if (cmd === 'stop_background_process') return { pid: 42, stopped: true };
    if (cmd === 'list_background_processes') return [
      { pid: 41, appDir: null, previewUrl: 'http://localhost:8080/' },
      { pid: 42, appDir, startedAt: 2150, previewUrl: 'http://localhost:45001/' },
    ];
    return null;
  });
  const registry = tools();
  await expect(registry.execute('app_list', {})).resolves.toMatchObject([
    { appId: 'demo', isRunning: true, url: 'http://localhost:45001/', port: 45001, preferredPort: 8080 },
  ]);
  await expect(registry.execute('app_stop', { appId: 'demo' })).resolves.toMatchObject({ pid: 42 });
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
    pid: 42, workspacePath: '/ws', startedAt: 2150,
  }));
  expect(rpc).not.toHaveBeenCalledWith('stop_background_process', expect.objectContaining({ pid: 41 }));
});

it('未挂载的应用同样报告正在监听的端口和清单首选端口', async () => {
  const appDir = '/work/apps/stats';
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'scan_workspace_apps') return [{ app_id: 'stats', appDir, command: 'node', port: 8080 }];
    if (cmd === 'list_background_processes') return [
      { pid: 52, appDir, previewUrl: 'http://[::1]:45002/' },
    ];
    return null;
  });
  await expect(tools().execute('app_list', {})).resolves.toMatchObject([
    { appId: 'demo', isRunning: false, port: 8080 },
    { appId: 'stats', isRunning: true, port: 45002, preferredPort: 8080 },
  ]);
});

it('读取应用列表期间切换项目后不再查询或混合两个项目的运行状态', async () => {
  rpc.mockImplementation(async cmd => {
    if (cmd === 'scan_workspace_apps') changeProject();
    return [];
  });
  await expect(tools().execute('app_list', {})).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).not.toHaveBeenCalledWith('list_background_processes', expect.anything());
});

it('宿主确认后端已经消失时，列表不再把之前的地址标为运行中', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/');
  rpc.mockResolvedValue([]);
  await expect(tools().execute('app_list', {})).resolves.toMatchObject([
    { appId: 'demo', isRunning: false, url: null, port: 8080 },
  ]);
  rpc.mockRejectedValue(new Error('host unavailable'));
  await expect(tools().execute('app_list', {})).resolves.toMatchObject([
    { appId: 'demo', isRunning: true, url: 'http://127.0.0.1:8080/' },
  ]);
});

it('切换项目时不能停止宿主复用的旧进程', async () => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
    if (cmd === 'allocate_app_port') return 8080;
    if (cmd === 'start_app_background_command') {
      changeProject();
      return { pid: 42, started: false, startedAt: 2150 };
    }
    return {};
  });
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).not.toHaveBeenCalledWith('stop_background_process', expect.anything());
  expect(get().apps[0]?.pid).toBe(99);
});

it.each(['app_stop', 'app_delete'])('%s 遇到进程拒绝退出时保留运行态和文件', async (command) => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/');
  rpc.mockImplementation(async (cmd) => cmd === 'stop_background_process'
    ? { pid: 41, stopped: false, reason: 'kill-failed' }
    : null);
  await expect(tools().execute(command, { appId: 'demo' })).rejects.toThrow('41');
  expect(get().apps[0]?.pid).toBe(41);
  expect(rpc).not.toHaveBeenCalledWith('unregister_app_backend_port', expect.anything());
  expect(rpc).not.toHaveBeenCalledWith('papr_delete_app', expect.anything());
});

it('已退出进程可以从应用列表清除运行态', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/');
  rpc.mockResolvedValue({ pid: 41, stopped: false, reason: 'not-found' });
  await expect(tools().execute('app_stop', { appId: 'demo' })).resolves.toMatchObject({ stopped: true });
  expect(get().apps[0]?.pid).toBeUndefined();
});

it('权限调整无法停止原服务时保留状态并且不启动重复进程', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/');
  rpc.mockResolvedValue({ pid: 41, stopped: false, reason: 'kill-failed' });
  const prev = { defaultLocal: 'none' as const, defaultNetwork: false, appOverrides: {} };
  const next = { ...prev, appOverrides: { demo: { local: 'read' as const, network: false } } };
  const result = await syncRunningBackendsToAccess(prev, next, '/ws');
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({ pid: 41 }));
  expect(rpc).not.toHaveBeenCalledWith('start_app_background_command', expect.anything());
  expect(get().apps[0]?.pid).toBe(41);
  expect(result.stoppedOnly).toEqual([]);
});

it('等待旧应用停机时切换项目，不能删除新项目的同名应用', async () => {
  get().setAppRunning('demo', 41, 'http://127.0.0.1:8080/');
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'stop_background_process') {
      changeProject();
      return { pid: 41, stopped: true };
    }
    return null;
  });
  await expect(tools().execute('app_delete', { appId: 'demo' })).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).not.toHaveBeenCalledWith('papr_delete_app', expect.anything());
  expect(get().apps[0]?.title).toBe('new');
});

it('读取权限失败时不能绕过覆盖配置安装依赖或启动进程', async () => {
  rpc.mockRejectedValue(new Error('permissions unavailable'));
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toThrow('permissions unavailable');
  expect(rpc).toHaveBeenCalledExactlyOnceWith('papr_get_app_settings');
});

it.each([false, true])('进程已退出时首轮就显示诊断，即使端口已有监听（%s）', async (listening) => {
  vi.useFakeTimers();
  try {
    rpc.mockImplementation(async (cmd) => {
      if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
      if (cmd === 'allocate_app_port') return 8080;
      if (cmd === 'start_app_background_command') return { pid: 42, started: true, startedAt: 2150 };
      if (cmd === 'check_port_available_structured') return { v4: listening, v6: false };
      if (cmd === 'background_process_alive') return false;
      if (cmd === 'background_process_exit_info') return { pid: 42, exitCode: 1, logTail: 'missing script' };
      if (cmd === 'check_port_owned_by') return true;
      if (cmd === 'check_port_bind_address') return ['127.0.0.1'];
      if (cmd === 'stop_background_process') return { pid: 42, stopped: false, reason: 'not-found' };
      return null;
    });
    let status = 'starting';
    const pending = tools().execute('app_start', { appId: 'demo' }).then(
      () => { status = 'running'; },
      (error) => { status = String(error); },
    );
    await vi.advanceTimersByTimeAsync(500);
    const first = status;
    await vi.advanceTimersByTimeAsync(21_000);
    await pending;
    expect(first).toContain('missing script');
    expect(rpc).not.toHaveBeenCalledWith('register_app_backend_port', expect.anything());
    expect(rpc).not.toHaveBeenCalledWith('check_port_available_detail', expect.anything());
  } finally {
    vi.useRealTimers();
  }
});

it.each(['check_port_owned_by', 'check_port_bind_address'])('宿主的 %s 命令失败时不报告启动成功', async (method) => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
    if (cmd === 'allocate_app_port') return 8080;
    if (cmd === 'start_app_background_command') return { pid: 42, started: true, startedAt: 2150 };
    if (cmd === 'check_port_available_structured') return { v4: true, v6: false };
    if (cmd === method) throw new Error('host disconnected');
    if (cmd === 'check_port_owned_by' || cmd === 'background_process_alive') return true;
    if (cmd === 'check_port_bind_address') return ['127.0.0.1'];
    if (cmd === 'stop_background_process') return { pid: 42, stopped: true };
    return null;
  });
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toThrow('host disconnected');
  expect(rpc).not.toHaveBeenCalledWith('register_app_backend_port', expect.anything());
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({ pid: 42, startedAt: 2150 }));
});

it('后端端口登记失败时停止新进程，不向应用报告启动成功', async () => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'none', defaultNetwork: false, appOverrides: {} };
    if (cmd === 'allocate_app_port') return 8080;
    if (cmd === 'start_app_background_command') return { pid: 42, started: true, startedAt: 2150 };
    if (cmd === 'check_port_available_structured') return { v4: true, v6: false };
    if (cmd === 'check_port_owned_by') return true;
    if (cmd === 'check_port_bind_address') return ['127.0.0.1'];
    if (cmd === 'register_app_backend_port') throw new Error('port registration failed');
    if (cmd === 'stop_background_process') return { pid: 42, stopped: true };
    return {};
  });
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toThrow('port registration failed');
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
    pid: 42, workspacePath: '/ws', startedAt: 2150,
  }));
  expect(get().apps[0]?.pid).toBeUndefined();
});

function expectInstallerCancellation(step: string) {
  const calls = rpc.mock.calls.filter(([cmd]) => cmd === 'cancel_running_command');
  if (step === 'install_app_npm_deps') {
    const install = rpc.mock.calls.find(([cmd]) => cmd === 'install_app_npm_deps');
    const { cancelToken } = install?.[1] as { cancelToken?: string };
    expect(cancelToken).toBeTruthy();
    expect(calls).toEqual([['cancel_running_command', { token: cancelToken }]]);
    expect(rpc).not.toHaveBeenCalledWith('allocate_app_port', expect.anything());
  } else {
    expect(calls).toEqual([]);
  }
}

it.each(['install_app_npm_deps', 'start_app_background_command'])('在 %s 中收窄权限，取消尚未登记的后端', async (step) => {
  const baseline = { defaultLocal: 'none' as const, defaultNetwork: false, appOverrides: {} };
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_get_app_settings') return baseline;
    if (cmd === step) {
      usePermissionStore.getState().setAppSettings({
        ...baseline, appOverrides: { '/ws::demo': { local: 'none', network: false } },
      });
      if (step === 'install_app_npm_deps') throw new Error('命令已取消');
    }
    if (cmd === 'allocate_app_port') return 8080;
    if (cmd === 'start_app_background_command') return { pid: 42 };
    if (cmd === 'stop_background_process') return { pid: 42, stopped: true };
    return {};
  });
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).not.toHaveBeenCalledWith('register_app_backend_port', expect.anything());
  expectInstallerCancellation(step);
  if (step === 'install_app_npm_deps') {
    expect(rpc).not.toHaveBeenCalledWith('start_app_background_command', expect.anything());
  } else {
    expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({ pid: 42 }));
  }
});

it.each(['install_app_npm_deps', 'start_app_background_command'])('在 %s 中切走项目，不回写进程或留下孤儿', async (step) => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'none', defaultNetwork: false, appOverrides: {} };
    if (cmd === step) changeProject();
    if (cmd === 'allocate_app_port') return 8080;
    if (cmd === 'start_app_background_command') return { pid: 42, started: true, startedAt: 2150 };
    if (cmd === 'check_port_available_structured') return { v4: true, v6: false };
    if (cmd === 'check_port_owned_by') return true;
    if (cmd === 'check_port_bind_address') return ['127.0.0.1'];
    return {};
  });
  await expect(tools().execute('app_start', { appId: 'demo' })).rejects.toMatchObject({ name: 'AbortError' });
  expect(rpc).not.toHaveBeenCalledWith('register_app_backend_port', expect.anything());
  expectInstallerCancellation(step);
  if (step === 'install_app_npm_deps') {
    expect(rpc).not.toHaveBeenCalledWith('start_app_background_command', expect.anything());
  } else {
    expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
      pid: 42, workspacePath: '/ws', startedAt: 2150,
    }));
  }
  expect(get().apps[0]?.title).toBe('new');
  expect(get().apps[0]?.pid).toBe(99);
});
