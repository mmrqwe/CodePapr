// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PaprManifest } from '@codepapr/types';
import { useAgentStore } from '../store/agentStore';
import { usePermissionStore as nativePermissions } from '../store/permissionStore';
import { usePermissionStore } from './permissionStore';
import { clearAppPosters, postAppEvent } from './appChannelHub';
import { usePaprBridge } from './usePaprBridge';

const { invoke, acquire, release } = vi.hoisted(() => ({
  invoke: vi.fn(), acquire: vi.fn(), release: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../utils/sleepPrevention', () => ({ acquireSleepPrevention: acquire, releaseSleepPrevention: release }));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const settings = { defaultLocal: 'read' as const, defaultNetwork: true, appOverrides: {} };
const manifest: PaprManifest = {
  spec: 'papr/0.1', name: 'Notes', local: 'read', network: true, agents: [{ name: 'notes' }],
};
const agentRequest = { agent: 'notes', task: 'Summarize my notes.' };
const originalStore = useAgentStore.getState();
const roots: Root[] = [];
const frames: HTMLIFrameElement[] = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function agentFixture() {
  const runs: Array<{
    stream: (event: unknown) => void;
    id: string;
    promise: ReturnType<typeof deferred<{ content: string }>>;
  }> = [];
  const worker = {
    runAppAgent: vi.fn((_args: unknown, stream: (event: unknown) => void, id: string) => {
      const promise = deferred<{ content: string }>();
      runs.push({ stream, id, promise });
      return promise.promise;
    }),
    cancelAppAgent: vi.fn(),
    hasActiveAppAgentRequests: () => runs.length > 0,
    detachAndCleanupWhenIdle: vi.fn(),
    destroy: vi.fn(),
  };
  useAgentStore.setState({ _appAgent: worker as never, ensureAgentForApp: async () => worker as never });
  return { worker, runs };
}

type Reply = { reqId?: string; type?: string; result?: unknown; error?: { code: string }; payload?: { seq?: number } };
function frame() {
  const iframe = document.createElement('iframe');
  frames.push(iframe);
  document.body.append(iframe);
  const replies: Reply[] = [];
  vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(message => { replies.push(message); });
  const send = (type: string, reqId?: string, payload?: unknown, documentId?: string, appId = 'notes') => {
    const event = new MessageEvent('message', { data: { __papr: true, type: 'papr://' + type, reqId, payload, documentId } });
    Object.defineProperties(event, {
      origin: { value: 'codepapr-app://' + appId },
      source: { value: iframe.contentWindow },
    });
    window.dispatchEvent(event);
  };
  const ready = (documentId = 'page-1') => send('app-ready', undefined, undefined, documentId);
  const responses = (id: string) => replies.filter(r => r.reqId === id && r.type !== 'stream');
  return { iframe, send, ready, replies, responses };
}

async function mount() {
  const page = frame();
  const iframeRef = { current: page.iframe as HTMLIFrameElement | null };
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  const onAppReady = vi.fn();
  function View(props: { appId: string; manifest: PaprManifest }) {
    usePaprBridge({ iframeRef, onAppReady, ...props });
    return null;
  }
  const render = async (appId = 'notes', def = manifest) => {
    await act(async () => { root.render(createElement(View, { appId, manifest: def })); });
  };
  await render();
  return { ...page, iframeRef, onAppReady, render };
}

beforeEach(() => {
  vi.stubEnv('TAURI_ENV_PLATFORM', 'macos');
  vi.clearAllMocks();
  invoke.mockReset().mockResolvedValue(null);
  usePermissionStore.getState().setAppSettings(settings);
  useAgentStore.setState({ workspacePath: '/mock/notes' });
});
afterEach(async () => {
  await act(async () => { for (const root of roots.splice(0)) root.unmount(); });
  for (const element of frames.splice(0)) element.remove();
  clearAppPosters();
  usePermissionStore.getState().clearAll();
  useAgentStore.setState(originalStore);
  vi.unstubAllEnvs();
});

it('queues through mount, then flushes in order once at ready before live events', async () => {
  const publish = (seq: number) => postAppEvent('notes', { channel: 'cards', seq, ts: 1, payload: seq });
  expect(publish(1)).toBe(false);
  const app = await mount();
  expect(publish(2)).toBe(false);
  app.ready();
  app.ready();
  expect(publish(3)).toBe(true);
  expect(app.onAppReady).toHaveBeenCalledOnce();
  expect(app.replies.filter(r => r.type === 'papr://event').map(r => r.payload?.seq)).toEqual([1, 2, 3]);
});

it('ignores a missing iframe while a second instance makes an ordinary request', async () => {
  const first = await mount();
  first.iframeRef.current = null;
  const second = await mount();
  await act(async () => second.send('db.set', 'set-1', { key: 'note', value: 2 }));
  expect(invoke.mock.calls.filter(([cmd]) => cmd === 'papr_storage_set')).toHaveLength(1);
  expect(second.responses('set-1')).toHaveLength(1);
});

it.each(['swap iframe', 'reload document', 'change app'])('does not return an earlier storage response to a new page on %s', async mode => {
  const first = await mount();
  first.ready('first');
  const request = deferred<string>();
  invoke.mockReturnValueOnce(request.promise);
  first.send('db.get', 'read', { key: 'note' }, 'first');
  const next = mode === 'swap iframe' ? frame() : first;
  first.iframeRef.current = next.iframe;
  if (mode === 'change app') await first.render('other');
  next.send('app-ready', undefined, undefined, 'next', mode === 'change app' ? 'other' : 'notes');
  await act(async () => request.resolve('old'));
  expect(next.responses('read')).toHaveLength(0);
});

it('executes a repeated in-flight storage request only once', async () => {
  const app = await mount();
  const pending = deferred<void>();
  invoke.mockReturnValue(pending.promise);
  app.send('db.set', 'same', { key: 'note', value: 1 });
  app.send('db.set', 'same', { key: 'note', value: 1 });
  await act(async () => pending.resolve());
  expect(invoke).toHaveBeenCalledOnce();
  expect(app.responses('same')).toHaveLength(1);
});

it('waits for saved settings before the very first app.info and network request', async () => {
  usePermissionStore.getState().clearAll();
  const load = deferred<typeof settings>();
  invoke.mockImplementation(cmd => cmd === 'papr_get_app_settings' ? load.promise : Promise.resolve('local fixture'));
  const app = await mount();
  app.send('app.info', 'initial');
  app.send('http.get', 'http', { url: 'https://example.invalid/notes' });
  expect(app.responses('initial')).toEqual([]);
  await act(async () => load.resolve(settings));
  expect(app.responses('initial')).toMatchObject([{ result: { local: 'read', network: true } }]);
  expect(app.responses('http')).toMatchObject([{ result: 'local fixture' }]);
});

it('rejects missing fs.write content without truncating the existing file and accepts an explicit empty string', async () => {
  const app = await mount();
  await act(async () => {
    app.send('fs.write', 'bad', { path: 'note' });
    app.send('fs.write', 'ok', { path: 'note', content: '' });
  });
  expect(app.responses('bad')).toMatchObject([{ error: { code: 'INVALID_REQUEST' } }]);
  expect(app.responses('ok')).toMatchObject([{ result: null }]);
  expect(invoke).toHaveBeenCalledOnce();
});

it('reports the effective command idle window to the SDK only while the tool is active', async () => {
  const { runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'build', agentRequest));
  runs[0].stream({ type: 'tool-call-start', toolName: 'bash', arguments: { timeout: 600 } });
  runs[0].stream({ type: 'tool-call-progress', toolName: 'bash', arguments: {} });
  runs[0].stream({ type: 'tool-call-end', toolName: 'bash', success: true });
  await act(async () => runs[0].promise.resolve({ content: 'done' }));
  const idle = app.replies.filter(reply => reply.type === 'papr://agent.idle');
  expect(idle).toMatchObject([300_000, 645_000, 300_000].map(idleTimeoutMs => ({
    payload: { reqId: 'build', idleTimeoutMs, waiting: false },
  })));
});

it('isolates worker request IDs even for two instances using the same iframe request ID', async () => {
  const { worker, runs } = agentFixture();
  const first = await mount();
  const other = await mount();
  await act(async () => {
    first.send('agent.run', 'shared', agentRequest);
    other.send('agent.run', 'shared', agentRequest);
  });
  expect(runs).toHaveLength(2);
  expect(runs[0].id).not.toBe(runs[1].id);
  first.send('agent.cancel', 'cancel', { reqId: 'shared' });
  expect(worker.cancelAppAgent).toHaveBeenCalledExactlyOnceWith(runs[0].id);
  await act(async () => runs[1].promise.resolve({ content: 'other' }));
  expect(other.responses('shared')).toMatchObject([{ result: { content: 'other' } }]);
});

it('settles cancellation immediately, ignores late stream/completion and leaves an ID reusable', async () => {
  const { runs } = agentFixture();
  const app = await mount();
  await act(async () => {
    app.send('agent.run', 'item', agentRequest);
    app.send('agent.run', 'item', agentRequest);
  });
  expect(runs).toHaveLength(1);
  app.send('agent.cancel', 'cancel', { reqId: 'item' });
  expect(app.responses('item')).toMatchObject([{ error: { code: 'CANCELLED' } }]);
  expect(release).toHaveBeenCalledOnce();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  runs[0].stream({ delta: 'obsolete' });
  await act(async () => runs[0].promise.resolve({ content: 'late' }));
  expect(runs).toHaveLength(2);
  await act(async () => runs[1].promise.resolve({ content: 'fresh' }));
  expect(app.responses('item')).toMatchObject([{ error: { code: 'CANCELLED' } }, { result: { content: 'fresh' } }]);
  expect(app.replies.some(r => r.type === 'stream')).toBe(false);
  expect(release).toHaveBeenCalledTimes(2);
});

it('cancels a running worker on same-window document reload, never on the same handshake', async () => {
  const { worker, runs } = agentFixture();
  const app = await mount();
  app.ready('v1');
  await act(async () => app.send('agent.run', 'item', agentRequest, 'v1'));
  app.ready('v1');
  expect(worker.cancelAppAgent).not.toHaveBeenCalled();
  app.ready('v2');
  expect(worker.cancelAppAgent).toHaveBeenCalledExactlyOnceWith(runs[0].id);
  expect(release).toHaveBeenCalledOnce();
  runs[0].stream({ delta: 'late' });
  expect(app.responses('item')).toEqual([]);
  expect(app.replies.some(r => r.type === 'stream')).toBe(false);
});

it('turns a rejected worker run into one error and releases its sleep hold', async () => {
  const { runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  await act(async () => runs[0].promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  expect(app.responses('item')).toMatchObject([{ error: { code: 'CANCELLED' } }]);
  expect(release).toHaveBeenCalledOnce();
});

it('does not dispatch a removed agent after asynchronous setup', async () => {
  const { worker, runs } = agentFixture();
  const setup = deferred<never>();
  useAgentStore.setState({ ensureAgentForApp: () => setup.promise });
  const app = await mount();
  app.send('agent.run', 'item', agentRequest);
  await app.render('notes', { ...manifest, agents: [] });
  await act(async () => setup.resolve(worker as never));
  expect(runs).toHaveLength(0);
  expect(app.responses('item')).toMatchObject([{ error: { code: 'PERMISSION_DENIED' } }]);
});

it('reports unsupported database values immediately without starting storage IPC', async () => {
  const app = await mount();
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const invalid = [undefined, 1n, circular, '文'.repeat(333_334)];
  for (const [i, value] of invalid.entries()) {
    app.send('db.set', 'bad' + i, { key: 'item', value });
    expect(app.responses('bad' + i)).toMatchObject([{ error: { code: 'INVALID_REQUEST' } }]);
  }
  expect(invoke).not.toHaveBeenCalled();
});

it.each([['ModelError', 'MODEL_ERROR'], ['TimeoutError', 'TIMEOUT'], ['AbortError', 'CANCELLED']])(
  'preserves the SDK code for localized %s messages', async (name, code) => {
    const { worker } = agentFixture();
    worker.runAppAgent.mockRejectedValueOnce(Object.assign(new Error('无法继续执行'), { name }));
    const app = await mount();
    await act(async () => app.send('agent.run', 'item', agentRequest));
    expect(app.responses('item')).toMatchObject([{ error: { code } }]);
    expect(release).toHaveBeenCalledOnce();
  },
);

it('releases the sleep hold and responds once if worker startup throws synchronously', async () => {
  const { worker } = agentFixture();
  worker.runAppAgent.mockImplementationOnce(() => { throw new Error('model not found'); });
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  expect(app.responses('item')).toMatchObject([{ error: { code: 'MODEL_ERROR' } }]);
  expect(acquire).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
});

it('still cancels all runs and releases every hold when one worker cancellation throws', async () => {
  const { worker } = agentFixture();
  worker.cancelAppAgent.mockImplementationOnce(() => { throw new Error('worker gone'); });
  const app = await mount();
  app.ready();
  await act(async () => {
    app.send('agent.run', 'one', agentRequest);
    app.send('agent.run', 'two', agentRequest);
  });
  app.ready('page-2');
  expect(worker.cancelAppAgent).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenCalledTimes(2);
});

it('keeps a running request and its streams when a requested workspace does not open', async () => {
  const { runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  invoke.mockImplementation(async command => {
    if (command === 'load_sessions') throw new Error('missing project');
    return null;
  });
  await expect(useAgentStore.getState().openWorkspace('/mock/missing')).rejects.toThrow();
  expect(useAgentStore.getState().workspacePath).toBe('/mock/notes');
  runs[0].stream({ content: 'partial' });
  await act(async () => runs[0].promise.resolve({ content: 'done' }));
  expect(app.replies).toContainEqual(expect.objectContaining({ type: 'stream', reqId: 'item' }));
  expect(app.responses('item')).toMatchObject([{ result: { content: 'done' } }]);
});

it('keeps the running App response after new settings retire its worker during a chat', async () => {
  const { worker, runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  useAgentStore.setState({ isLoading: true });
  useAgentStore.getState().setSettings({ systemPrompt: 'new project instructions' });
  expect(useAgentStore.getState()._appAgent).toBeNull();
  expect(worker.destroy).not.toHaveBeenCalled();
  expect(worker.detachAndCleanupWhenIdle).toHaveBeenCalledOnce();
  const next = agentFixture();
  runs[0].stream({ content: 'partial' });
  await act(async () => runs[0].promise.resolve({ content: 'done' }));
  expect(app.replies).toContainEqual(expect.objectContaining({ type: 'stream', reqId: 'item' }));
  expect(app.responses('item')).toMatchObject([{ result: { content: 'done' } }]);
  expect(useAgentStore.getState()._appAgent).toBe(next.worker);
  expect(release).toHaveBeenCalledOnce();
});

it('cancels a retiring worker on a real switch and drops a late result after reopening the path', async () => {
  const { worker, runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  useAgentStore.getState().setSettings({ systemPrompt: 'new project instructions' });
  useAgentStore.getState().closeWorkspace();
  expect(worker.cancelAppAgent).toHaveBeenCalledWith(runs[0].id);
  expect(release).toHaveBeenCalledOnce();
  useAgentStore.setState({ workspacePath: '/mock/notes' });
  runs[0].stream({ content: 'stale' });
  await act(async () => runs[0].promise.resolve({ content: 'stale' }));
  expect(app.replies.some(item => item.type === 'stream')).toBe(false);
  expect(app.responses('item')).toMatchObject([{ error: { code: 'NO_AGENT' } }]);
});

it('does not destroy a replacement worker when an older one fails', async () => {
  const { worker, runs } = agentFixture();
  const app = await mount();
  await act(async () => app.send('agent.run', 'item', agentRequest));
  const next = agentFixture();
  await act(async () => runs[0].promise.reject(Object.assign(new Error('gone'), { name: 'WorkerCrashError' })));
  expect(useAgentStore.getState()._appAgent).toBe(next.worker);
  expect(worker.destroy).not.toHaveBeenCalled();
  expect(next.worker.destroy).not.toHaveBeenCalled();
  expect(app.responses('item')).toMatchObject([{ error: { code: 'NO_AGENT' } }]);
});

function mountSdk(app: Awaited<ReturnType<typeof mount>>, readyState: DocumentReadyState = 'complete', backendUrl?: string) {
  const parent = {
    postMessage(message: { type: string; reqId?: string; payload?: unknown; documentId?: string }) {
      app.send(message.type.slice('papr://'.length), message.reqId, message.payload, message.documentId);
    },
  };
  type Sdk = {
    agent: { run: (args: typeof agentRequest, stream: (event: unknown) => void) => Promise<unknown> };
    events: { on: (channel: string, cb: (event: { seq: number }) => void) => () => void };
    app: { info: () => Promise<{ appId: string }>; theme: () => string | null };
  };
  const page = Object.assign(new EventTarget(), { parent, console: {}, papr: undefined as Sdk | undefined, __PAPR_BACKEND_URL: backendUrl });
  const post = vi.mocked(app.iframe.contentWindow!.postMessage);
  post.mockImplementation(message => {
    const event = new MessageEvent('message', { data: message });
    Object.defineProperty(event, 'source', { value: parent });
    page.dispatchEvent(event);
  });
  const source = readFileSync(resolve(__dirname, '../../src-tauri/resources/papr-sdk.js'), 'utf8');
  const doc = document.implementation.createHTMLDocument();
  Object.defineProperty(doc, 'readyState', { value: readyState });
  new Function('window', 'document', 'crypto', source)(page, doc, crypto);
  return { page, post, sdk: page.papr! };
}

it('holds the automatic first publication until the app module has subscribed', async () => {
  const publish = (seq: number) => postAppEvent('notes', { channel: 'cards', seq, ts: 1, payload: seq });
  expect(publish(1)).toBe(false);
  const app = await mount();
  const { page, sdk } = mountSdk(app, 'loading', 'http://127.0.0.1:3137');
  expect(app.onAppReady).toHaveBeenCalledOnce();
  expect(app.onAppReady).toHaveBeenCalledWith('http://127.0.0.1:3137');
  await expect(sdk.app.info()).resolves.toMatchObject({ appId: 'notes' });
  expect(publish(2)).toBe(false);
  const seen: number[] = [];
  const off = sdk.events.on('cards', event => seen.push(event.seq));
  page.dispatchEvent(new Event('load'));
  page.dispatchEvent(new Event('load'));
  expect(publish(2)).toBe(true);
  expect(publish(3)).toBe(true);
  off();
  publish(4);
  expect(seen).toEqual([1, 2, 3]);
  expect(app.onAppReady).toHaveBeenCalledOnce();
});

it('ignores a delayed load from the previous page and sends the current theme at each handshake', async () => {
  const app = await mount();
  const first = mountSdk(app, 'loading');
  const next = mountSdk(app, 'interactive');
  const seen = vi.fn();
  next.sdk.events.on('cards', seen);
  first.page.dispatchEvent(new Event('load'));
  expect(postAppEvent('notes', { channel: 'cards', seq: 1, ts: 1, payload: 1 })).toBe(false);
  next.page.dispatchEvent(new Event('load'));
  expect(seen).toHaveBeenCalledOnce();
  expect(first.sdk.app.theme()).toBeTruthy();
  expect(next.sdk.app.theme()).toBe(first.sdk.app.theme());
  expect(app.onAppReady).toHaveBeenCalledTimes(2);
});

it('runs the bundled SDK through the bridge, including a long tool and a pending user decision', async () => {
  const { worker, runs } = agentFixture();
  useAgentStore.setState({ settings: { ...useAgentStore.getState().settings, toolIpcTimeoutMs: 600_000 } });
  const app = await mount();
  const { page, post } = mountSdk(app);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const permissions = nativePermissions.getState();
  try {
    const stream = vi.fn();
    const pending = page.papr!.agent.run(agentRequest, stream);
    await Promise.resolve();
    expect(runs).toHaveLength(1);
    vi.advanceTimersByTime(500_000);
    const approval = permissions.requestExternalAccess('/mock/input', 'read', '/mock/notes');
    vi.advanceTimersByTime(900_000);
    await permissions.respondToExternalAccess(false, 'file');
    await approval;
    vi.advanceTimersByTime(500_000);
    runs[0].stream({ delta: 'working' });
    vi.advanceTimersByTime(500_000);
    runs[0].promise.resolve({ content: 'done' });
    await expect(pending).resolves.toEqual({ content: 'done' });
    expect(stream).toHaveBeenCalledExactlyOnceWith({ delta: 'working' });
    expect(worker.cancelAppAgent).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await Promise.resolve();
    post.mockClear();
    const next = permissions.requestExternalAccess('/mock/input', 'read', '/mock/notes');
    await permissions.respondToExternalAccess(false, 'file');
    await next;
    expect(post).not.toHaveBeenCalled();
  } finally {
    await permissions.respondToExternalAccess(false, 'file');
    vi.useRealTimers();
  }
});
