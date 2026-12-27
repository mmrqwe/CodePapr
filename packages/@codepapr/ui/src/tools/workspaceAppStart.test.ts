import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { beginAppWorkspace } from '../papr/appWorkspaceLifecycle';
import { usePermissionStore } from '../papr/permissionStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { registerWorkspaceTools } from './workspaceTools';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const state = useAppRuntimeStore.getState;
const appId = 'demo';

function start(signal?: AbortSignal) {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, '/work', undefined, undefined, { mode: 'app' });
  return registry.execute('app_start', { appId }, { signal });
}

beforeEach(() => {
  rpc.mockReset();
  usePermissionStore.getState().clearAll();
  beginAppWorkspace();
  state().clearApps();
  state().mountApp({
    appId, title: 'Demo', command: 'node', args: ['server.js'], port: 8080, html: '', filePath: 'index.html',
    manifestJson: JSON.stringify({ spec: 'papr/0.1', name: appId, local: 'read', network: true }),
  });
  state().setAppRunning(appId, 41, 'http://127.0.0.1:45000/');
});

it('recovers an exited backend on explicit start even with the dock closed', async () => {
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'background_process_alive') return (args as { pid: number }).pid === 42;
    if (cmd === 'check_port_available') return true;
    if (cmd === 'papr_get_app_settings') return { defaultLocal: 'read', defaultNetwork: false, appOverrides: {} };
    if (cmd === 'allocate_app_port') return 45001;
    if (cmd === 'start_app_background_command') return { pid: 42, started: true, startedAt: 2150 };
    if (cmd === 'check_port_available_structured') return { v4: true, v6: false };
    if (cmd === 'check_port_owned_by') return true;
    if (cmd === 'check_port_bind_address') return ['127.0.0.1'];
    return null;
  });
  await expect(start()).resolves.toMatchObject({ appId, started: true, pid: 42, url: 'http://127.0.0.1:45001/' });
  expect(rpc).toHaveBeenCalledWith('check_port_available', { port: 45000 });
  expect(rpc).toHaveBeenCalledWith('unregister_app_backend_port', { appId });
  expect(rpc).toHaveBeenCalledWith('register_app_backend_port', { appId, port: 45001 });
  expect(state().apps[0]?.pid).toBe(42);
});

it.each(['alive', 'busy port', 'probe failed', 'new process', 'new workspace', 'cancel'])(
  'does not launch a duplicate after a changed or inconclusive probe (%s)', async reason => {
    const controller = new AbortController();
    rpc.mockImplementation(async cmd => {
      if (cmd === 'background_process_alive') {
        if (reason === 'probe failed') throw new Error('host offline');
        return reason === 'alive';
      }
      if (cmd === 'check_port_available') {
        if (reason === 'new workspace') beginAppWorkspace();
        if (reason === 'new process') state().setAppRunning(appId, 51, 'http://127.0.0.1:45001/');
        if (reason === 'cancel') controller.abort();
        return reason !== 'busy port';
      }
      throw new Error('unexpected call ' + cmd);
    });
    await expect(start(controller.signal)).rejects.toThrow();
    expect(rpc).toHaveBeenCalledWith('background_process_alive', { pid: 41 });
    expect(rpc).not.toHaveBeenCalledWith('unregister_app_backend_port', expect.anything());
    expect(rpc).not.toHaveBeenCalledWith('install_app_npm_deps', expect.anything());
    expect(state().apps[0]?.pid).toBe(reason === 'new process' ? 51 : 41);
  },
);
