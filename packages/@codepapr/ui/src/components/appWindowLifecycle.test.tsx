// @vitest-environment jsdom
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAgentStore } from '../store/agentStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { usePermissionStore } from '../papr/permissionStore';
import { appOriginFor } from '../papr/appIframe';
import { AppDockPanel } from './AppDockPanel';
import { AppModal } from './AppModal';

const { invoke, launch } = vi.hoisted(() => ({ invoke: vi.fn(), launch: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../tools/appBackendLaunch', () => ({ launchAppBackend: launch }));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const editor = { appId: 'editor', title: 'Editor', filePath: 'index.html', html: '', createdAt: 1, updatedAt: 1 };
const server = { ...editor, appId: 'server', title: 'Server', command: 'node', port: 3000 };
const runtime = useAppRuntimeStore.getState;
let node: HTMLElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  invoke.mockResolvedValue(null);
  useAgentStore.setState({ workspacePath: '/mock/project' });
  usePermissionStore.getState().setAppSettings({ defaultLocal: 'read', defaultNetwork: false, appOverrides: {} });
  useAppRuntimeStore.setState({ apps: [server, editor], openedAppId: null });
  node = document.body.appendChild(document.createElement('div'));
  root = createRoot(node);
});

afterEach(async () => {
  await act(async () => root.unmount());
  node.remove();
  runtime().clearApps();
  usePermissionStore.getState().clearAll();
  vi.useRealTimers();
});

function row(title: string) {
  return node.querySelector<HTMLButtonElement>(`button[aria-label="${title}"]`)!;
}

async function open(title: string) {
  await act(async () => {
    row(title).click();
    row(title).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
}

it.each(['remount', 'select', 'market', 'close'])('keeps the latest window when the first backend finishes after %s', async path => {
  let started!: () => void;
  launch.mockImplementationOnce(() => new Promise<void>(resolve => { started = resolve; }));
  const panel = <><AppDockPanel lang="en" /><AppModal lang="en" /></>;
  await act(async () => root.render(panel));
  await open('Server');
  expect(launch).toHaveBeenCalledOnce();
  if (path === 'remount') {
    await act(async () => root.render(null)); // Switch to the file tree, then back.
    await act(async () => root.render(panel));
    await open('Editor');
  } else if (path === 'select') {
    await act(async () => row('Editor').click());
  } else {
    await act(async () => runtime().openAppModal('editor'));
    if (path === 'close') await act(async () => runtime().closeAppModal());
  }
  const expected = path === 'select' || path === 'close' ? null : 'editor';
  expect(runtime().openedAppId).toBe(expected);
  const frame = node.querySelector('iframe');
  await act(async () => {
    runtime().setAppRunning('server', 23, 'http://127.0.0.1:3000/');
    started();
  });
  expect(runtime().openedAppId).toBe(expected);
  expect(node.querySelector('iframe')).toBe(frame);
  expect(runtime().apps[0].pid).toBe(23);
});

it('detects an exited backend even when opened from the market without the dock', async () => {
  runtime().setAppRunning('server', 23, 'http://127.0.0.1:3137/');
  runtime().openAppModal('server');
  invoke.mockImplementation(async command => {
    if (command === 'background_process_alive') return false;
    if (command === 'check_port_available') return true;
    return null;
  });
  await act(async () => root.render(<StrictMode><AppModal lang="en" /></StrictMode>));
  const frame = node.querySelector('iframe');
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(invoke).toHaveBeenCalledWith('check_port_available', { port: 3137 });
  expect(invoke.mock.calls.filter(([name]) => name === 'background_process_alive')).toHaveLength(1);
  expect(node.textContent).toContain('Restart');
  expect(node.querySelector('iframe')).toBe(frame);
  expect(launch).not.toHaveBeenCalled();
});

it('ignores late exit probes and never overlaps checks for a busy app', async () => {
  let finish!: (alive: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  runtime().setAppRunning('server', 23, 'http://127.0.0.1:3000/');
  runtime().openAppModal('server');
  invoke.mockImplementation(async (command, args) => {
    if (command === 'background_process_alive') return args.pid === 23 ? pending : true;
    if (command === 'check_port_available') return true;
    return null;
  });
  await act(async () => root.render(<><AppDockPanel lang="en" /><AppModal lang="en" /></>));
  await act(async () => vi.advanceTimersByTimeAsync(30_001));
  expect(invoke.mock.calls.filter(([name]) => name === 'background_process_alive')).toHaveLength(1);
  await act(async () => runtime().setAppRunning('server', 45, 'http://127.0.0.1:3000/'));
  await act(async () => finish(false));
  await act(async () => vi.advanceTimersByTimeAsync(15_001));
  expect(invoke).toHaveBeenCalledWith('background_process_alive', { pid: 45 });
  expect(runtime().apps[0].pid).toBe(45);
  expect(invoke).not.toHaveBeenCalledWith('check_port_available', expect.anything());
});

it('shares a pending check from the dock when the window opens and tolerates a port still in use', async () => {
  let finish!: (alive: boolean) => void;
  const pending = new Promise<boolean>(resolve => { finish = resolve; });
  runtime().setAppRunning('server', 23, 'http://127.0.0.1:3000/');
  invoke.mockImplementation(async command => {
    if (command === 'background_process_alive') return pending;
    if (command === 'check_port_available') return false;
    return null;
  });
  await act(async () => root.render(<><AppDockPanel lang="en" /><AppModal lang="en" /></>));
  await act(async () => vi.advanceTimersByTimeAsync(0));
  await open('Server');
  await act(async () => vi.advanceTimersByTimeAsync(0));
  await act(async () => finish(false));
  expect(invoke.mock.calls.filter(([name]) => name === 'background_process_alive')).toHaveLength(1);
  expect(invoke).toHaveBeenCalledWith('check_port_available', { port: 3000 });
  expect(runtime().apps[0].pid).toBe(23);
  expect(node.textContent).not.toContain('Restart');
});

it('keeps the form through a port change and offers an explicit reload only then', async () => {
  runtime().openAppModal('server');
  await act(async () => root.render(<AppModal lang="en" />));
  const frame = node.querySelector('iframe');
  await act(async () => runtime().setAppRunning('server', 23, 'http://127.0.0.1:3000/'));
  expect(node.querySelector('[role="alert"]')).toBeNull();
  await act(async () => runtime().setAppRunning('server', 45, 'http://127.0.0.1:3137/'));
  expect(node.querySelector('iframe')).toBe(frame);
  expect(node.querySelector('[role="alert"]')?.textContent).toMatch(/port.*reload/i);
  await act(async () => node.querySelector<HTMLButtonElement>('button[title="Reload"]')!.click());
  expect(node.querySelector('iframe')).not.toBe(frame);
  expect(node.querySelector('[role="alert"]')).toBeNull();
});

it('uses the endpoint actually served when an existing process reconnects during initial load', async () => {
  runtime().openAppModal('server');
  await act(async () => root.render(<AppModal lang="en" />));
  const frame = node.querySelector('iframe')!;
  const ready = new MessageEvent('message', {
    origin: appOriginFor('server'),
    source: frame.contentWindow,
    data: {
      __papr: true, type: 'papr://app-ready', documentId: 'restored',
      payload: { backendUrl: 'http://127.0.0.1:3137' },
    },
  });
  await act(async () => { window.dispatchEvent(ready); });
  await act(async () => runtime().setAppRunning('server', 23, 'http://127.0.0.1:3137/'));
  expect(node.querySelector('[role="alert"]')).toBeNull();
  expect(node.querySelector('iframe')).toBe(frame);
});
