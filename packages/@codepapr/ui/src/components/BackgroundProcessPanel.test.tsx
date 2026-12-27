// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { BackgroundProcessPanel } from './BackgroundProcessPanel';
import { usePreviewStore } from '../store/previewStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const entry = {
  pid: 90, command: 'node', args: [], startedAt: 1,
  previewUrl: 'http://127.0.0.1:4100/', appDir: '/a/.CodePapr/apps/demo',
};
let root: Root;
let container: HTMLDivElement;
const render = (path: string) => act(async () => {
  root.render(<BackgroundProcessPanel workspacePath={path} lang="en" />);
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.mockReset();
  useAppRuntimeStore.getState().clearApps();
  usePreviewStore.getState().closePreviewSession();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('discards a previous workspace process list that finishes last', async () => {
  let respond!: (rows: unknown[]) => void;
  rpc.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
  rpc.mockResolvedValue([{ ...entry, pid: 91 }]);
  await render('/a');
  await render('/b');
  expect(container.textContent).toContain('PID 91');
  await act(async () => respond([entry]));
  expect(container.textContent).toContain('PID 91');
  expect(container.textContent).not.toContain('PID 90');
});

it('uses the app directory for confirmations and leaves a failed stop-all preview attached', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const title = "Demo $& $' $$";
  useAppRuntimeStore.getState().mountApp({
    appId: 'demo', title, port: 4000, html: '', filePath: 'demo', appDir: entry.appDir,
  });
  rpc.mockImplementation(async (cmd) => cmd === 'stop_all_background_processes'
    ? { stopped: 0, failed: 1 }
    : [entry]);
  await render('/a');
  await act(async () => { container.querySelectorAll('button')[2]?.click(); });
  expect(usePreviewStore.getState().activePreviewSession?.appDir).toBe(entry.appDir);
  await act(async () => { container.querySelectorAll('button')[1]?.click(); });
  expect(rpc).toHaveBeenCalledWith('stop_all_background_processes', expect.objectContaining({
    workspacePath: '/a', processes: [{ pid: 90, startedAt: 1 }],
  }));
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining(title));
  expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(entry.pid);
});

it('allows a list that is slower than the polling interval to finish before polling again', async () => {
  vi.useFakeTimers();
  let resolve!: (rows: unknown[]) => void;
  rpc.mockImplementation(() => new Promise(done => { resolve = done; }));
  await render('/a');
  await act(async () => { await vi.advanceTimersByTimeAsync(11000); });
  expect(rpc).toHaveBeenCalledTimes(1);
  await act(async () => resolve([entry]));
  expect(container.textContent).toContain('PID 90');
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(rpc).toHaveBeenCalledTimes(2);
});

it('disables overlapping stops and keeps previews through temporary removal during a failed stop', async () => {
  vi.useFakeTimers();
  const rows = [{ ...entry, appDir: null }, { ...entry, appDir: null, pid: 91 }];
  let resolve!: (response: unknown) => void;
  let stopping = false;
  rpc.mockImplementation(async command => {
    if (command === 'stop_background_process') {
      stopping = true;
      return new Promise(done => { resolve = done; });
    }
    // The native host temporarily removes this entry while waiting for process exit.
    return stopping ? [] : rows;
  });
  await render('/a');
  const buttons = () => container.querySelectorAll('button');
  await act(async () => { buttons()[2].click(); });
  await act(async () => { buttons()[3].click(); });
  expect(rpc).toHaveBeenCalledWith('stop_background_process', expect.objectContaining({
    workspacePath: '/a', pid: 90, startedAt: 1,
  }));
  expect(buttons()[1].disabled).toBe(true);
  expect(buttons()[5].disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(5500); });
  expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(90);
  stopping = false;
  await act(async () => resolve({ stopped: false, reason: 'kill-failed' }));
  expect(buttons()[5].disabled).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(5500); });
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Process 90');
  expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(90);
  await act(async () => { buttons()[0].click(); });
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('retains the last valid list and preview on malformed IPC responses', async () => {
  rpc.mockResolvedValue([{ ...entry, appDir: null }]);
  await render('/a');
  const buttons = () => container.querySelectorAll('button');
  await act(async () => { buttons()[2].click(); });
  rpc.mockResolvedValueOnce(null);
  await act(async () => { buttons()[0].click(); });
  expect(container.querySelector('[role="alert"]')).not.toBeNull();
  expect(container.textContent).toContain('PID 90');
  rpc.mockResolvedValueOnce(null);
  await act(async () => { buttons()[3].click(); });
  expect(usePreviewStore.getState().activePreviewSession?.pid).toBe(90);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Process 90');
});
