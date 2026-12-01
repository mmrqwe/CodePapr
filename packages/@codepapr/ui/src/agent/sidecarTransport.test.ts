import { beforeEach, describe, expect, it, vi } from 'vitest';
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
});
