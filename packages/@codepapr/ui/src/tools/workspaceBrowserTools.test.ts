import { invoke } from '@tauri-apps/api/core';
import { ToolRegistry } from '@codepapr/core';
import { beforeEach, expect, it, vi } from 'vitest';
import { useBrowserViewStore } from '../store/browserViewStore';
import { usePreviewStore } from '../store/previewStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { registerWorkspaceTools } from './workspaceTools';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const view = useBrowserViewStore.getState;
const preview = usePreviewStore.getState;
const page = { workspacePath: '/a', startedAt: 1234, url: 'http://localhost:4298/', title: 'Fixture' };

function tools(path = '/a') {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, path);
  return registry;
}

beforeEach(() => {
  rpc.mockReset();
  view().setPageSession(null);
  preview().closePreviewSession();
  useAppRuntimeStore.getState().clearApps();
});

it('closes only the requested workspace even when the visible preview belongs to a different project', async () => {
  const other = { ...page, workspacePath: '/b' };
  preview().openPreviewSession({ ...other, pid: 22 });
  view().setPageSession(other);
  rpc.mockResolvedValue({ workspacePath: '/a', closed: true });
  await tools().execute('browser', { action: 'close', stopLinkedProcess: true });
  expect(rpc).toHaveBeenCalledExactlyOnceWith('close_browser_page', { workspacePath: '/a' });
  expect(preview().activePreviewSession?.pid).toBe(22);
  expect(view().pageSession).toBe(other);
});

it('leaves app backends alone even if the app list has not yet loaded', async () => {
  preview().openPreviewSession({ ...page, pid: 23, appDir: '/a/.CodePapr/apps/demo' });
  rpc.mockResolvedValue({ workspacePath: '/a', closed: true });
  await expect(tools().execute('browser', { action: 'close', stopLinkedProcess: true }))
    .resolves.toMatchObject({ stoppedLinkedProcess: false });
  expect(rpc).toHaveBeenCalledExactlyOnceWith('close_browser_page', { workspacePath: '/a' });
  expect(preview().activePreviewSession).toBeNull();
});

it('keeps the preview for retry if the workspace-scoped process refuses to stop', async () => {
  preview().openPreviewSession({ ...page, pid: 24, appDir: null });
  rpc.mockImplementation(async cmd => cmd === 'stop_background_process'
    ? { pid: 24, stopped: false, reason: 'kill-failed' }
    : { workspacePath: '/a', closed: true });
  await expect(tools().execute('browser', { action: 'close', stopLinkedProcess: true })).rejects.toThrow('24');
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
    workspacePath: '/a', pid: 24, startedAt: page.startedAt,
  }));
  expect(preview().activePreviewSession?.pid).toBe(24);
});

it('preserves a new page and preview that replaced the closing page', async () => {
  preview().openPreviewSession({ ...page, pid: 24 });
  view().setPageSession(page);
  const replacement = { ...page, title: 'Another tab' };
  rpc.mockImplementation(async () => {
    view().setPageSession(replacement);
    preview().openPreviewSession({ ...replacement, pid: 25 });
    return { workspacePath: '/a', closed: true };
  });
  await tools().execute('browser', { action: 'close', stopLinkedProcess: true });
  expect(view().pageSession).toBe(replacement);
  expect(preview().activePreviewSession?.pid).toBe(25);
  expect(rpc).not.toHaveBeenCalledWith('stop_background_process', expect.anything());
});

it('keeps late browser results out of the current workspace and does not reopen a closed page', async () => {
  const other = { ...page, workspacePath: '/b' };
  rpc.mockImplementationOnce(async () => {
    view().setPageSession(other);
    return page;
  });
  const registry = tools();
  await registry.execute('browser', { action: 'open', url: page.url });
  expect(view().pageSession).toBe(other);
  view().setPageSession(null);
  rpc.mockImplementationOnce(async () => {
    view().setPageSession(null);
    return page;
  });
  await registry.execute('browser', { action: 'open', url: page.url });
  expect(view().pageSession).toBeNull();
});
