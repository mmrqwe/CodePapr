// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppModal } from './AppModal';
import { PluginOverlayHost } from './PluginOverlayHost';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { useAgentStore } from '../store/agentStore';
import { usePermissionStore } from '../papr/permissionStore';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const initialStore = useAgentStore.getState();
const settings = { defaultLocal: 'read' as const, defaultNetwork: false, appOverrides: {} };
const runtime = useAppRuntimeStore.getState;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubEnv('TAURI_ENV_PLATFORM', 'macos');
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValue(null);
  usePermissionStore.getState().setAppSettings(settings);
  useAgentStore.setState({ workspacePath: '/fixture/demo' });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  runtime().clearApps();
  usePermissionStore.getState().clearAll();
  useAgentStore.setState(initialStore);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const frame = () => host.querySelector('iframe')!;

function send(type: string, payload?: unknown, reqId?: string) {
  const event = new MessageEvent('message', { data: { __papr: true, type: 'papr://' + type, payload, reqId } });
  Object.defineProperties(event, {
    origin: { value: 'codepapr-app://demo' }, source: { value: frame().contentWindow },
  });
  window.dispatchEvent(event);
}

async function mount(kind: 'app' | 'plugin'): Promise<AppInstance> {
  const app: AppInstance = {
    appId: 'demo', title: 'Test', html: '', filePath: 'index.html', appDir: '/fixture/global/demo',
    scope: 'global', createdAt: 1, updatedAt: 2,
    manifestJson: JSON.stringify({ name: 'Test', kind, lifecycle: { persistPosition: false } }),
  };
  runtime().mountApp(app);
  runtime().openAppModal('demo');
  await act(async () => root.render(kind === 'app' ? <AppModal lang="en" /> : <PluginOverlayHost lang="en" />));
  return app;
}

it.each(['app', 'plugin'] as const)('a late SDK handshake clears the initialization warning for the current %s', async kind => {
  await mount(kind);
  act(() => frame().dispatchEvent(new Event('load')));
  await act(async () => vi.advanceTimersByTimeAsync(2600));
  expect(host.textContent).toContain('failed to initialize');
  act(() => send('app-ready'));
  expect(host.textContent).not.toContain('failed to initialize');
});

it('changing language never arms a second timeout for a working plugin', async () => {
  await mount('plugin');
  const original = frame();
  act(() => send('app-ready'));
  await act(async () => root.render(<PluginOverlayHost lang="zh-CN" />));
  await act(async () => vi.advanceTimersByTimeAsync(10_001));
  expect(frame()).toBe(original);
  expect(host.textContent).not.toContain('应用加载失败');
});

it.each(['app', 'plugin'] as const)('a %s copied from global to project gets a fresh iframe even with matching timestamps', async kind => {
  const app = await mount(kind);
  const original = frame();
  act(() => {
    send('app-ready');
    send('console', { message: 'Only for the global document' });
  });
  act(() => runtime().mountApp({ ...app, scope: 'workspace', appDir: '/fixture/project/demo' }));
  expect(frame()).not.toBe(original);
  if (kind === 'app') {
    act(() => host.querySelector<HTMLButtonElement>('[title="Console"]')!.click());
    expect(host.textContent).not.toContain('Only for the global document');
  }
});

it('preserves plugin dimensions without saved coordinates, and temp positions while mounted', async () => {
  runtime().hydratePluginUi({ chrome: { demo: { enabled: true, visible: true, width: 432, height: 236, sizeSource: 'user' } } });
  await mount('plugin');
  const overlay = host.querySelector<HTMLElement>('[data-plugin-overlay]')!;
  expect(overlay.style.width).toBe('432px');
  expect(overlay.style.height).toBe('236px');
  act(() => runtime().setOverlayLayout('demo', { x: 72, y: 81, width: 432, height: 236 }));
  expect(overlay.style.left).toBe('72px');
  expect(overlay.style.top).toBe('81px');
});

it('a same-name project app without a manifest cannot inherit the global app definition', async () => {
  const app = await mount('app');
  act(() => runtime().mountApp({ ...app, scope: 'workspace', appDir: '/fixture/project/demo', manifestJson: undefined }));
  const replies = vi.spyOn(frame().contentWindow!, 'postMessage');
  await act(async () => send('app.info', {}, 'about'));
  expect(replies).toHaveBeenCalledWith(
    expect.objectContaining({ reqId: 'about', error: expect.objectContaining({ code: 'NO_MANIFEST' }) }),
    'codepapr-app://demo',
  );
});

it('shrinks to the viewport without permanently replacing a saved width on narrow startup', async () => {
  runtime().hydratePluginUi({ chrome: { demo: { enabled: true, visible: true, width: 870, height: 570, sizeSource: 'user' } } });
  vi.stubGlobal('innerWidth', 680);
  try {
    await mount('plugin');
    const card = host.querySelector<HTMLElement>('[data-plugin-overlay]')!;
    expect(card.style.width).toBe('664px');
    vi.stubGlobal('innerWidth', 1440);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(card.style.width).toBe('870px');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('replacing a fullscreen app by a plugin only leaves the pinned copy', async () => {
  const app = await mount('app');
  act(() => {
    runtime().mountApp({ ...app, manifestJson: JSON.stringify({ kind: 'plugin', name: 'Widget' }) });
    runtime().pinPlugin('demo');
  });
  expect(runtime().openedAppId).toBeNull();
  expect(runtime().pinnedPluginIds).toEqual(['demo']);
  expect(frame()).toBeNull();
  act(() => runtime().mountApp(app));
  expect(runtime().pinnedPluginIds).toEqual([]);
});

it.each(['app', 'plugin'] as const)('does not pile up file polls while the first %s read is still pending', async kind => {
  let release!: (mtime: number) => void;
  const read = new Promise<number>(resolve => { release = resolve; });
  const poll = vi.fn().mockReturnValueOnce(read).mockResolvedValue(2);
  invoke.mockImplementation(cmd => cmd === 'app_frontend_mtime' ? poll() : Promise.resolve(null));
  await mount(kind);
  const original = frame();
  await act(async () => vi.advanceTimersByTimeAsync(4800));
  expect(poll).toHaveBeenCalledOnce();
  await act(async () => release(1));
  await act(async () => vi.advanceTimersByTimeAsync(1500));
  expect(frame()).not.toBe(original);
});

it.each(['app', 'plugin'] as const)('retries permission loading on %s reload after a transient failure', async kind => {
  usePermissionStore.getState().clearAll();
  const load = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(settings);
  invoke.mockImplementation(cmd => cmd === 'papr_get_app_settings' ? load() : Promise.resolve(null));
  await mount(kind);
  expect(usePermissionStore.getState().appSettings).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reload this app to try again');
  await act(async () => host.querySelector<HTMLButtonElement>('[title="Reload"]')!.click());
  expect(usePermissionStore.getState().appSettings).toEqual(settings);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});
