import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import {
  cancelExternalAccessRequests,
  isPermissionWaitActive,
  usePermissionStore,
} from './permissionStore';

describe('permissionStore', () => {
  beforeEach(() => {
    cancelExternalAccessRequests();
    usePermissionStore.setState({
      pendingRequest: null,
      allowedExternalDirs: [],
      allowedExternalFiles: [],
      yolo: false,
    });
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'grant_external_access') {
        return {
          yolo: false,
          allowedDirs: ['/tmp'],
          allowedFiles: [],
        };
      }
      if (command === 'get_external_access_policy') {
        return { yolo: false, allowedDirs: [], allowedFiles: [] };
      }
      if (command === 'set_external_access_yolo') {
        return { yolo: true, allowedDirs: [], allowedFiles: [] };
      }
      return undefined;
    });
  });

  it('queues requests and returns denial to the waiting tool', async () => {
    const first = usePermissionStore
      .getState()
      .requestExternalAccess('/tmp/first.txt', 'read', '/workspace');
    const second = usePermissionStore
      .getState()
      .requestExternalAccess('/tmp/second.txt', 'read', '/workspace');

    expect(usePermissionStore.getState().pendingRequest?.path).toBe('/tmp/first.txt');

    await usePermissionStore.getState().respondToExternalAccess(false, 'file');
    await expect(first).resolves.toEqual({ approved: false, scope: 'file' });
    expect(usePermissionStore.getState().pendingRequest?.path).toBe('/tmp/second.txt');

    await usePermissionStore.getState().respondToExternalAccess(true, 'directory');
    await expect(second).resolves.toEqual({ approved: true, scope: 'directory' });
    expect(invokeMock).toHaveBeenCalledWith('grant_external_access', {
      workspacePath: '/workspace',
      rawPath: '/tmp',
      scope: 'directory',
    });
    expect(usePermissionStore.getState().pendingRequest).toBeNull();
  });

  it.each([
    ['/note.txt', '/note.txt'],
    ['C:\\note.txt', 'C:/note.txt'],
    ['\\\\?\\F:\\note.txt', '//?/F:/note.txt'],
    ['\\\\host\\share\\note.txt', '//host/share/note.txt'],
    ['\\\\?\\UNC\\host\\share\\note.txt', '//?/UNC/host/share/note.txt'],
  ])('never grants a whole volume for a root file %s', async (file, rawPath) => {
    const decision = usePermissionStore.getState().requestExternalAccess(file, 'read', '/workspace');
    await usePermissionStore.getState().respondToExternalAccess(true, 'directory');
    expect(invokeMock).toHaveBeenCalledExactlyOnceWith('grant_external_access', {
      workspacePath: '/workspace', rawPath, scope: 'file',
    });
    await expect(decision).resolves.toEqual({ approved: true, scope: 'file' });
  });

  it('does not resolve a request until the user responds', async () => {
    let settled = false;
    const request = usePermissionStore
      .getState()
      .requestExternalAccess('/tmp/wait.txt', 'read', '/workspace')
      .then(() => {
        settled = true;
      });

    await Promise.resolve();
    expect(settled).toBe(false);
    await usePermissionStore.getState().respondToExternalAccess(false, 'file');
    await request;
    expect(settled).toBe(true);
  });

  it('hydrates YOLO without adding an automatic permanent grant', async () => {
    await usePermissionStore.getState().setYolo(true);
    expect(usePermissionStore.getState().yolo).toBe(true);
    expect(usePermissionStore.getState().allowedExternalDirs).toEqual([]);
  });

  it.each(['success', 'failure'])('ignores a late grant %s after aborting its request', async (outcome) => {
    const store = usePermissionStore.getState();
    const controller = new AbortController();
    const first = store.requestExternalAccess('/tmp/a', 'write', '/project', true, controller.signal)
      .catch(error => error.name);
    const firstId = usePermissionStore.getState().pendingRequest!.id;
    const second = store.requestDangerousCommand('next', 'test').catch(() => null);
    let finish!: () => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success'
        ? resolve({ yolo: false, allowedDirs: [], allowedFiles: ['/tmp/a'] })
        : reject(new Error('disconnected'));
    }));
    const response = store.respondToExternalAccess(true, 'file', firstId);
    await store.respondToExternalAccess(true, 'file', firstId);
    expect(invokeMock).toHaveBeenCalledOnce();
    controller.abort();
    await expect(first).resolves.toBe('AbortError');
    const next = usePermissionStore.getState().pendingRequest!;
    expect(next.command).toBe('next');
    finish();
    await response;
    expect(usePermissionStore.getState().pendingRequest).toBe(next);
    expect(isPermissionWaitActive()).toBe(true);
    await store.respondToExternalAccess(false, 'file', next.id);
    await expect(second).resolves.toBe(false);
    expect(isPermissionWaitActive()).toBe(false);
  });

  it('rejects a stale response without deciding the next command', async () => {
    const store = usePermissionStore.getState();
    const a = store.requestDangerousCommand('first', 'test').catch(() => null);
    const b = store.requestDangerousCommand('second', 'test').catch(() => null);
    const id = usePermissionStore.getState().pendingRequest!.id;
    await store.respondToExternalAccess(true, 'file', id);
    await store.respondToExternalAccess(true, 'file', id);
    await expect(a).resolves.toBe(true);
    expect(usePermissionStore.getState().pendingRequest?.command).toBe('second');
    await store.respondToExternalAccess(false, 'file');
    await expect(b).resolves.toBe(false);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it.each(['signal', 'untracked'])('keeps a shared prompt when the original %s waiter is cancelled', async (mode) => {
    const store = usePermissionStore.getState();
    const controller = new AbortController();
    const signal = mode === 'signal' ? controller.signal : undefined;
    const first = store.requestExternalAccess('/tmp/a', 'read', '/project', true, signal).catch(error => error.name);
    const prompt = usePermissionStore.getState().pendingRequest;
    const other = new AbortController();
    const second = store.requestExternalAccess('/tmp/a', 'read', '/project', true, other.signal).catch(() => null);
    if (signal) controller.abort();
    else cancelExternalAccessRequests(undefined, { onlyUntracked: true });
    await expect(first).resolves.toBe('AbortError');
    expect(usePermissionStore.getState().pendingRequest).toBe(prompt);
    await store.respondToExternalAccess(true, 'file');
    await expect(second).resolves.toEqual({ approved: true, scope: 'file' });
    expect(invokeMock).toHaveBeenCalledOnce();
    expect(isPermissionWaitActive()).toBe(false);
  });

  it('keeps distinct workspaces and allowed scopes separate for the same path', async () => {
    const store = usePermissionStore.getState();
    const a = store.requestExternalAccess('/tmp/a', 'read', '/a', true).catch(() => null);
    const b = store.requestExternalAccess('/tmp/a', 'read', '/b', true).catch(() => null);
    const c = store.requestExternalAccess('/tmp/a', 'read', '/b', false).catch(() => null);
    await store.respondToExternalAccess(false, 'file');
    expect(usePermissionStore.getState().pendingRequest?.workspacePath).toBe('/b');
    await store.respondToExternalAccess(true, 'file');
    expect(usePermissionStore.getState().pendingRequest?.allowFile).toBe(false);
    await store.respondToExternalAccess(false, 'file');
    expect((await Promise.all([a, b, c])).map(value => value?.approved)).toEqual([false, true, false]);
  });
});
