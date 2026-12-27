import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { _sidecarHostBridgeEventsForTest, attachSidecarHostBridge } from './sidecarHostBridge';
import { SidecarTransport } from './sidecarTransport';
import { cancelExternalAccessRequests, usePermissionStore } from '../store/permissionStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));

const events = _sidecarHostBridgeEventsForTest();
type Handler = (event: { payload: unknown }) => void;
const listeners = new Map<string, Set<Handler>>();
function emit(name: string, payload: unknown) {
  for (const handler of listeners.get(name) ?? []) handler({ payload });
}
function listenerCount() {
  return [...listeners.values()].reduce((count, handlers) => count + handlers.size, 0);
}

describe('sidecar host bridge events', () => {
  afterEach(() => {
    cancelExternalAccessRequests();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    listeners.clear();
    vi.resetAllMocks();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.mocked(listen).mockImplementation(async (name, handler) => {
      const handlers = listeners.get(name) ?? new Set<Handler>();
      listeners.set(name, handlers);
      handlers.add(handler as Handler);
      return () => { handlers.delete(handler as Handler); };
    });
  });

  it('keeps permission and mutation event names stable', () => {
    expect(_sidecarHostBridgeEventsForTest()).toEqual({
      permission: 'agent-runtime://permission-request',
      cancel: 'agent-runtime://permission-cancel',
      mutated: 'agent-runtime://workspace-mutated',
    });
  });

  it('asks and responds only once for shared App and chat runtime permissions', async () => {
    const prompt = vi.spyOn(usePermissionStore.getState(), 'requestDangerousCommand');
    const refresh = vi.fn();
    const options = { runtimeId: 'shared', onWorkspaceMutated: refresh };
    const [app, chat] = await Promise.all([attachSidecarHostBridge(options), attachSidecarHostBridge(options)]);
    const request = { runtimeId: 'shared', requestId: 'cmd-1', kind: 'dangerousCommand', command: 'test' };
    try {
      prompt.mockResolvedValue(true);
      emit(events.permission, { ...request, runtimeId: 'unrelated' });
      emit(events.permission, request);
      emit(events.mutated, { runtimeId: 'shared', paths: ['first'] });
      expect(prompt).toHaveBeenCalledOnce();
      expect(refresh).toHaveBeenCalledExactlyOnceWith(['first']);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledExactlyOnceWith('agent_runtime_permission_respond', {
        requestId: 'cmd-1', approved: true, scope: 'once',
      }));

      prompt.mockImplementation(() => new Promise(() => {}));
      emit(events.permission, { ...request, requestId: 'cmd-2' });
      const signal = prompt.mock.lastCall![3] as AbortSignal;
      app();
      app();
      expect(signal.aborted).toBe(false);
      emit(events.cancel, { runtimeId: 'shared', requestId: 'cmd-2' });
      expect(signal.aborted).toBe(true);
      emit(events.permission, { ...request, requestId: 'cmd-3' });
      const pending = prompt.mock.lastCall![3] as AbortSignal;
      chat();
      expect(pending.aborted).toBe(true);
      expect(listenerCount()).toBe(0);
    } finally {
      app();
      chat();
    }
  });

  it.each([
    ['directory', '/external'],
    ['file', '/external/note.txt'],
  ] as const)('persists the selected %s once, then acknowledges just the current read', async (scope, rawPath) => {
    const release = await attachSidecarHostBridge({ runtimeId: 'shared' });
    vi.mocked(invoke).mockResolvedValueOnce({ yolo: false, allowedDirs: [], allowedFiles: [] });
    try {
      emit(events.permission, {
        runtimeId: 'shared', requestId: 'read', workspacePath: '/workspace',
        path: '/external/note.txt', operation: 'read', exists: true, allowFile: true,
      });
      await usePermissionStore.getState().respondToExternalAccess(true, scope);
      expect(invoke).toHaveBeenNthCalledWith(1, 'grant_external_access', { workspacePath: '/workspace', rawPath, scope });
      expect(invoke).toHaveBeenNthCalledWith(2, 'agent_runtime_permission_respond', {
        requestId: 'read', approved: true, scope: 'once',
      });
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      release();
    }
  });

  it('denies the current read when the persistent grant fails', async () => {
    const release = await attachSidecarHostBridge({ runtimeId: 'shared' });
    vi.mocked(invoke).mockRejectedValueOnce(new Error('permission storage unavailable'));
    try {
      emit(events.permission, {
        runtimeId: 'shared', requestId: 'read', workspacePath: '/workspace',
        path: '/external/note.txt', operation: 'read', exists: true, allowFile: true,
      });
      await usePermissionStore.getState().respondToExternalAccess(true, 'directory');
      expect(invoke).toHaveBeenNthCalledWith(2, 'agent_runtime_permission_respond', {
        requestId: 'read', approved: false, scope: 'once',
      });
    } finally {
      release();
    }
  });

  it('only refreshes the initiating transport and accepts legacy events without an ID', async () => {
    vi.mocked(invoke).mockResolvedValue('rt-shared-mutations');
    const appRefresh = vi.fn();
    const chatRefresh = vi.fn();
    const app = new SidecarTransport({ onWorkspaceMutated: appRefresh });
    const chat = new SidecarTransport({ onWorkspaceMutated: chatRefresh });
    const payload = { runtimeId: 'rt-shared-mutations', paths: ['a.ts'] };
    try {
      await vi.waitFor(() => expect(listeners.get(events.mutated)?.size).toBe(1));
      app.setRequestOwner(id => id === 'app-run');
      chat.setRequestOwner(id => id === 'chat-run');
      emit(events.mutated, { ...payload, requestId: 'chat-run' });
      expect(chatRefresh).toHaveBeenCalledExactlyOnceWith(payload.paths);
      expect(appRefresh).not.toHaveBeenCalled();
      emit(events.mutated, { ...payload, requestId: 'app-run' });
      expect(appRefresh).toHaveBeenCalledExactlyOnceWith(payload.paths);
      for (const requestId of ['detached', '', null, 123]) emit(events.mutated, { ...payload, requestId });
      expect(appRefresh).toHaveBeenCalledOnce();
      expect(chatRefresh).toHaveBeenCalledOnce();
      emit(events.mutated, payload);
      expect(chatRefresh).toHaveBeenCalledTimes(2);
      expect(appRefresh).toHaveBeenCalledTimes(2);
      chat.terminate();
      emit(events.mutated, { ...payload, requestId: 'chat-run' });
      expect(appRefresh).toHaveBeenCalledTimes(2);
    } finally {
      chat.terminate();
      app.terminate();
    }
    expect(listenerCount()).toBe(0);
  });

  it('rolls back partial registration and allows a clean retry', async () => {
    const register = vi.mocked(listen).getMockImplementation()!;
    vi.mocked(listen).mockImplementationOnce(register).mockRejectedValueOnce(new Error('cancel registration failed'));
    await expect(attachSidecarHostBridge({ runtimeId: 'retry' })).rejects.toThrow('registration failed');
    expect(listenerCount()).toBe(0);
    const release = await attachSidecarHostBridge({ runtimeId: 'retry' });
    expect(listenerCount()).toBe(3);
    release();
    expect(listenerCount()).toBe(0);
  });

  it('cleans up earlier and late listeners when detached during registration', async () => {
    const register = vi.mocked(listen).getMockImplementation()!;
    const late = vi.fn();
    let finish!: () => void;
    const pending = new Promise<() => void>((resolve) => { finish = () => resolve(late); });
    vi.mocked(listen).mockImplementationOnce(register).mockImplementationOnce(() => pending);
    const controller = new AbortController();
    const attaching = attachSidecarHostBridge({ runtimeId: 'late', signal: controller.signal });
    await vi.waitFor(() => expect(vi.mocked(listen).mock.calls.length).toBeGreaterThanOrEqual(2));
    controller.abort();
    expect(listenerCount()).toBe(0);
    finish();
    await attaching;
    expect(late).toHaveBeenCalledOnce();
    expect(listenerCount()).toBe(0);
  });
});
