// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PreviewSessionPanel } from './PreviewSessionPanel';
import { usePreviewStore, type PreviewSession } from '../store/previewStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_command: string): Promise<unknown> => ({ closed: true })),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

function openPreview(overrides?: Partial<PreviewSession>) {
  usePreviewStore.getState().openPreviewSession({
    pid: 4242,
    url: 'http://localhost:5173/',
    title: 'preview',
    workspacePath: '/tmp/ws',
    openedAt: 1,
    ...overrides,
  });
}

describe('PreviewSessionPanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    usePreviewStore.setState({ activePreviewSession: null });
    useAppRuntimeStore.getState().clearApps();
    invokeMock.mockReset();
  });

  async function clickClose() {
    await act(async () => { container.querySelectorAll('button')[1]?.click(); });
  }

  it('keeps the next preview open if the previous close request resolves late', async () => {
    openPreview();
    act(() => root.render(<PreviewSessionPanel workspacePath="/tmp/ws" />));
    invokeMock.mockImplementationOnce(async () => { openPreview({ pid: 4243, title: 'next' }); });
    await clickClose();
    expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(4243);
    expect(invokeMock).not.toHaveBeenCalledWith('stop_background_process', expect.anything());
  });

  it('does not claim a command on a similar port and reports an unsuccessful stop', async () => {
    useAppRuntimeStore.getState().mountApp({ appId: 'demo', title: 'Demo', html: '', filePath: 'demo', port: 517 });
    openPreview();
    act(() => root.render(<PreviewSessionPanel workspacePath="/tmp/ws" lang="en" />));
    invokeMock.mockImplementation(async (cmd) => cmd === 'stop_background_process'
      ? { pid: 4242, stopped: false, reason: 'kill-failed' } : { closed: true });
    expect(container.querySelector('iframe')?.getAttribute('sandbox')).not.toContain('allow-same-origin');
    await clickClose();
    expect(container.textContent).toContain('Process 4242');
    expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(4242);
  });

  it('leaves an app backend running after its preview closes, even before the app list is ready', async () => {
    openPreview({ appDir: '/tmp/ws/.CodePapr/apps/demo' });
    act(() => root.render(<PreviewSessionPanel workspacePath="/tmp/ws" />));
    await clickClose();
    expect(invokeMock).not.toHaveBeenCalledWith('stop_background_process', expect.anything());
    expect(usePreviewStore.getState().activePreviewSession).toBeNull();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // 回归 #24：挂载时 iframe 只创建一次——旧实现挂载后立即 bump frameKey，
  // key 变更强制卸载刚挂载的 iframe 再重挂同一 URL（双重加载）。
  it('creates the iframe only once on mount', () => {
    const createElementSpy = vi.spyOn(document, 'createElement');
    openPreview();

    act(() => {
      root.render(<PreviewSessionPanel workspacePath="/tmp/ws" lang="zh-CN" />);
    });

    const iframeCreations = createElementSpy.mock.calls.filter(
      (call) => String(call[0]).toLowerCase() === 'iframe'
    ).length;
    expect(iframeCreations).toBe(1);
  });

  it('remounts the iframe when the preview session changes', () => {
    const createElementSpy = vi.spyOn(document, 'createElement');
    openPreview();

    act(() => {
      root.render(<PreviewSessionPanel workspacePath="/tmp/ws" lang="zh-CN" />);
    });

    act(() => {
      usePreviewStore.getState().openPreviewSession({
        pid: 4242,
        url: 'http://localhost:5173/other',
        title: 'preview 2',
        workspacePath: '/tmp/ws',
        openedAt: 2,
      });
    });

    const iframeCreations = createElementSpy.mock.calls.filter(
      (call) => String(call[0]).toLowerCase() === 'iframe'
    ).length;
    expect(iframeCreations).toBe(2);
  });
});
