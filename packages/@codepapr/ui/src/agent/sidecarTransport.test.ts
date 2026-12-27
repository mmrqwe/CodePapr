import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { MainToAgentWorkerMessage } from './agentWorkerProtocol';
import { attachSidecarHostBridge } from './sidecarHostBridge';
import { SidecarTransport } from './sidecarTransport';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('./sidecarHostBridge', () => ({ attachSidecarHostBridge: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('SidecarTransport', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(attachSidecarHostBridge).mockResolvedValue(vi.fn());
    vi.mocked(listen).mockResolvedValue(vi.fn());
  });
  afterEach(() => { vi.useRealTimers(); });

  it('waits for send acknowledgement before writing later frames for the same runtime', async () => {
    const firstSend = deferred<void>();
    const messages: MainToAgentWorkerMessage[] = [];
    vi.mocked(invoke).mockImplementation((method, args) => {
      if (method === 'agent_runtime_start') return Promise.resolve('rt-order');
      if (method === 'agent_runtime_send' && typeof args === 'object' && 'line' in args) {
        messages.push(JSON.parse(String(args.line)));
        if (messages.length === 1) return firstSend.promise;
      }
      return Promise.resolve(undefined);
    });
    const oldTransport = new SidecarTransport();
    const wait = { type: 'permission-wait', waiting: true } as const;
    const resume = { type: 'permission-wait', waiting: false } as const;
    const cancel = { type: 'cancel-session', requestId: 'old-chat' } as const;

    oldTransport.post(wait);
    oldTransport.post(resume);
    await vi.waitFor(() => expect(messages).toEqual([wait]));
    oldTransport.post(cancel);

    const replacement = new SidecarTransport();
    const ping = { type: 'ping' } as const;
    replacement.post(ping);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(4));
    oldTransport.terminate();
    expect(messages).toEqual([wait]);

    firstSend.resolve();
    await vi.waitFor(() => expect(messages).toEqual([wait, resume, cancel, ping]));
    replacement.terminate();
  });

  it('unsubscribes a listener that finishes attaching after termination', async () => {
    const exit = deferred<() => void>();
    const unlistenFrame = vi.fn();
    const unlistenExit = vi.fn();
    const detachHostBridge = vi.fn();
    vi.mocked(invoke).mockResolvedValue('rt-detach');
    vi.mocked(attachSidecarHostBridge).mockResolvedValue(detachHostBridge);
    vi.mocked(listen)
      .mockResolvedValueOnce(unlistenFrame)
      .mockImplementationOnce(() => exit.promise);

    const transport = new SidecarTransport();
    transport.post({ type: 'ping' });
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
    transport.terminate();

    expect(unlistenFrame).toHaveBeenCalledOnce();
    expect(detachHostBridge).toHaveBeenCalledOnce();
    exit.resolve(unlistenExit);
    await vi.waitFor(() => expect(unlistenExit).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledExactlyOnceWith('agent_runtime_start');
  });

  it('does not stop a shared runtime when just one agent fails', async () => {
    vi.mocked(invoke).mockResolvedValue('rt-shared');
    const chat = new SidecarTransport();
    const app = new SidecarTransport();
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(4));
    chat.terminate({ kill: true });
    app.post({ type: 'ping' });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('agent_runtime_send', expect.objectContaining({
      runtimeId: 'rt-shared',
    })));
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_stop', expect.anything());
    app.terminate({ kill: true });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('agent_runtime_stop', { runtimeId: 'rt-shared' }));
  });

  it('waits for old stop before starting a replacement on the same connection', async () => {
    const stop = deferred<void>();
    let alive = true;
    vi.mocked(invoke).mockImplementation(async (method) => {
      if (method === 'agent_runtime_start') return alive ? 'rt-old' : 'rt-new';
      if (method === 'agent_runtime_stop') {
        await stop.promise;
        alive = false;
      }
    });
    const old = new SidecarTransport();
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
    old.terminate({ kill: true });
    const replacement = new SidecarTransport();
    replacement.post({ type: 'ping' });
    try {
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('agent_runtime_stop', { runtimeId: 'rt-old' }));
      await Promise.resolve();
      expect(invoke).toHaveBeenCalledTimes(2);
    } finally {
      stop.resolve();
    }
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('agent_runtime_send', expect.objectContaining({
      runtimeId: 'rt-new',
    })));
    replacement.terminate();
  });

  it('stops a late startup if it was killed and has no replacement', async () => {
    const start = deferred<string>();
    vi.mocked(invoke).mockImplementation((method) =>
      method === 'agent_runtime_start' ? start.promise : Promise.resolve());
    const transport = new SidecarTransport();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    transport.terminate({ kill: true });
    start.resolve('rt-late');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('agent_runtime_stop', { runtimeId: 'rt-late' }));
    expect(listen).not.toHaveBeenCalled();
  });

  it('detaches all subscribers on exit and ignores late frames on reconnect', async () => {
    vi.mocked(invoke).mockResolvedValue('rt-lost');
    const chat = new SidecarTransport();
    const app = new SidecarTransport();
    const lost = vi.fn();
    const frame = vi.fn();
    chat.addErrorListener(lost);
    app.addErrorListener(lost);
    chat.addMessageListener(frame);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(4));
    const emit = (name: string, payload: object) => {
      for (const [event, handler] of vi.mocked(listen).mock.calls) {
        if (event === name) handler({ event, id: 0, payload });
      }
    };
    const exit = { runtimeId: 'rt-lost', code: null, error: 'codepapr-server connection lost' };
    emit('agent-runtime://exit', exit);
    expect(lost).toHaveBeenCalledTimes(2);
    expect(lost).toHaveBeenCalledWith(expect.objectContaining({ detail: exit.error }));
    vi.mocked(invoke).mockResolvedValue('rt-retry');
    const next = new SidecarTransport();
    next.addErrorListener(lost);
    next.addMessageListener(frame);
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(6));
    emit('agent-runtime://exit', exit);
    emit('agent-runtime://frame', { runtimeId: 'rt-lost', message: { type: 'pong' } });
    emit('agent-runtime://frame', { runtimeId: 'rt-retry', message: { type: 'pong' } });
    expect(lost).toHaveBeenCalledTimes(2);
    expect(frame).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_stop', expect.anything());
    next.terminate();
  });

  it('bounds a hung write and unblocks queued sends for a surviving owner', async () => {
    vi.useFakeTimers();
    const blocked = deferred<void>();
    let writes = 0;
    vi.mocked(invoke).mockImplementation((method) => {
      if (method === 'agent_runtime_start') return Promise.resolve('rt-send');
      if (method === 'agent_runtime_send' && ++writes === 1) return blocked.promise;
      return Promise.resolve();
    });
    const old = new SidecarTransport();
    const error = vi.fn();
    old.addErrorListener(error);
    old.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(0);
    const other = new SidecarTransport();
    other.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(error).toHaveBeenCalledOnce();
    expect(writes).toBe(2);
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_stop', expect.anything());
    blocked.resolve();
    other.terminate();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('delivers queued cancellation after a forced detach if the shared process stays alive', async () => {
    vi.useFakeTimers();
    const slow = deferred<void>();
    const writes: string[] = [];
    vi.mocked(invoke).mockImplementation((method, args) => {
      if (method === 'agent_runtime_start') return Promise.resolve('rt-cancel');
      if (method === 'agent_runtime_send' && typeof args === 'object' && 'line' in args) {
        writes.push(JSON.parse(String(args.line)).type);
        if (writes.length === 1) return slow.promise;
      }
      return Promise.resolve();
    });
    const app = new SidecarTransport();
    const chat = new SidecarTransport();
    chat.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(0);
    chat.post({ type: 'cancel-session', requestId: 'running' });
    chat.post({ type: 'ping' });
    chat.terminate({ kill: true });
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual(['ping', 'cancel-session']);
    app.terminate();
  });

  it('bounds a hung stop, refuses a retiring runtime, and allows a fresh ID', async () => {
    vi.useFakeTimers();
    const stop = deferred<void>();
    let runtimeId = 'rt-retiring';
    vi.mocked(invoke).mockImplementation((method) => {
      if (method === 'agent_runtime_start') return Promise.resolve(runtimeId);
      if (method === 'agent_runtime_stop') return stop.promise;
      return Promise.resolve();
    });
    const old = new SidecarTransport();
    await vi.advanceTimersByTimeAsync(0);
    old.terminate({ kill: true });
    const same = new SidecarTransport();
    const rejected = vi.fn();
    same.addErrorListener(rejected);
    same.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(rejected).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_send', expect.anything());
    runtimeId = 'rt-fresh';
    const fresh = new SidecarTransport();
    fresh.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith('agent_runtime_send', expect.objectContaining({ runtimeId }));
    stop.resolve();
    fresh.terminate();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not stop the replacement when a killed startup returns its ID late', async () => {
    vi.useFakeTimers();
    const late = deferred<string>();
    vi.mocked(invoke).mockImplementationOnce(() => late.promise).mockResolvedValue('rt-claimed');
    const old = new SidecarTransport();
    await vi.advanceTimersByTimeAsync(0);
    old.terminate({ kill: true });
    const next = new SidecarTransport();
    next.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(0);
    late.resolve('rt-claimed');
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith('agent_runtime_send', expect.objectContaining({ runtimeId: 'rt-claimed' }));
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_stop', expect.anything());
    next.terminate();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds startup RPC and listener registration without leaking a late listener', async () => {
    vi.useFakeTimers();
    const error = vi.fn();
    const registration = deferred<() => void>();
    const late = vi.fn();
    vi.mocked(invoke).mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue('rt-slow');
    const hanging = new SidecarTransport();
    hanging.addErrorListener(error);
    await vi.advanceTimersByTimeAsync(120_001);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('start timed out') }));

    vi.mocked(listen).mockImplementationOnce(() => registration.promise);
    const slow = new SidecarTransport();
    slow.addErrorListener(error);
    slow.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(error).toHaveBeenCalledTimes(2);
    registration.resolve(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith('agent_runtime_send', expect.anything());
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['silent', 'queued', 'active'])('checks process liveness before retiring a shared %s runtime', async (state) => {
    vi.useFakeTimers();
    const write = deferred<void>();
    const runtimeId = 'rt-' + state;
    vi.mocked(invoke).mockImplementation((method) => {
      if (method === 'agent_runtime_start') return Promise.resolve(runtimeId);
      return method === 'agent_runtime_send' && state === 'queued' ? write.promise : Promise.resolve();
    });
    const chat = new SidecarTransport();
    const app = new SidecarTransport();
    const error = vi.fn();
    app.addErrorListener(error);
    chat.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(5000);
    chat.post({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(5000);
    if (state === 'active') {
      const event = 'agent-runtime://frame';
      const message = { type: 'app-agent-stream', requestId: 'app', event: { type: 'content-delta', delta: 'ok' } };
      for (const [name, listener] of vi.mocked(listen).mock.calls) {
        if (name === event) listener({ event, id: 0, payload: { runtimeId, message } });
      }
    }
    chat.terminate({ kill: true, unresponsive: true });
    write.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (state === 'silent') {
      expect(error).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledWith('agent_runtime_stop', { runtimeId });
    } else {
      expect(error).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith('agent_runtime_stop', expect.anything());
    }
    app.terminate();
    expect(vi.getTimerCount()).toBe(0);
  });
});
