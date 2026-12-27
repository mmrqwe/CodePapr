// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTtsPlayer, type UseTtsPlayerReturn } from './useTtsPlayer';

type Handler = (event: { payload: unknown }) => void;
const { invoke, listeners } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: new Map<string, Handler>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (key: string, fn: Handler) => {
    listeners.set(key, fn);
    return () => { if (listeners.get(key) === fn) listeners.delete(key); };
  }),
}));
vi.mock('../store/agentStore', () => ({ useAgentStore: { getState: () => ({ settings: { lang: 'en' } }) } }));

function response(cmd: string) {
  if (cmd === 'tts_server_status') return false;
  if (cmd === 'tts_check_installed') return { installed: true };
  if (cmd === 'tts_is_playing') return false;
}

describe('TTS lifecycle', () => {
  let root: Root;
  let player: UseTtsPlayerReturn;
  function Probe({ enabled }: { enabled: boolean }) {
    player = useTtsPlayer(enabled);
    return null;
  }
  async function render(enabled = true) {
    await act(async () => { root.render(<Probe enabled={enabled} />); });
  }
  async function wait(ms: number) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }
  async function emit(key: string, payload: unknown = null) {
    await act(async () => { listeners.get(key)?.({ payload }); });
  }
  const count = (name: string) => invoke.mock.calls.filter(([cmd]) => cmd === name).length;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    invoke.mockReset().mockImplementation(async (cmd: string) => response(cmd));
    root = createRoot(document.createElement('div'));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    listeners.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('leaves the service alone when experimental voice is disabled', async () => {
    await render(false);
    expect(invoke).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);
    await render();
    expect(count('tts_server_status')).toBe(1);
    await render(false);
    expect(listeners.size).toBe(0);
    expect(count('tts_stop_playback')).toBe(1);
  });

  it('keeps a newer server event when the initial probe returns late', async () => {
    let release!: (value: boolean) => void;
    invoke.mockImplementation(async (cmd: string) => cmd === 'tts_server_status'
      ? new Promise<boolean>((resolve) => { release = resolve; })
      : response(cmd));
    await render();
    await emit('tts-server-started', { device: 'cuda', model_version: 'v4', half_precision: true });
    await act(async () => release(false));
    expect(player.serverStatus).toBe('running');
    expect(player.serverDevice).toBe('cuda');
  });

  it.each(['tts-server-stopped', 'tts-server-error', 'tts-server-started'])(
    'stops polling on %s and never schedules a poll from a late start reply', async (event) => {
      let release!: () => void;
      invoke.mockImplementation(async (cmd: string) => cmd === 'tts_server_start'
        ? new Promise<void>((resolve) => { release = resolve; })
        : response(cmd));
      await render();
      await act(async () => { player.startServer(); player.startServer(); });
      expect(count('tts_server_start')).toBe(1);
      expect(player.serverStatus).toBe('starting');
      await emit(event, 'test');
      await act(async () => release());
      const calls = count('tts_server_status');
      await wait(12_000);
      expect(count('tts_server_status')).toBe(calls);
      expect(player.serverStatus).toBe(event === 'tts-server-started' ? 'running' : event === 'tts-server-error' ? 'error' : 'stopped');
    }
  );

  it('releases a stalled startup and lets a later real event recover', async () => {
    await render();
    await act(async () => { player.startServer(); });
    await wait(120_100);
    expect(player.serverStatus).toBe('error');
    expect(player.lastError).toBeTruthy();
    await emit('tts-server-started');
    expect(player.serverStatus).toBe('running');
    expect(player.lastError).toBeNull();
  });

  it('does not leak a delayed start after the chat pane is gone', async () => {
    let release!: () => void;
    invoke.mockImplementation(async (cmd: string) => cmd === 'tts_server_start'
      ? new Promise<void>((resolve) => { release = resolve; })
      : response(cmd));
    await render();
    await act(async () => { player.startServer(); });
    await act(async () => { root.render(null); });
    await act(async () => release());
    const calls = count('tts_server_status');
    await wait(15_000);
    expect(count('tts_server_status')).toBe(calls);
    expect(listeners.size).toBe(0);
  });

  it('keeps at most one status probe in flight and discards a late positive after stop', async () => {
    await render();
    let release!: () => void;
    invoke.mockImplementation(async (cmd: string) => cmd === 'tts_server_status'
      ? new Promise<boolean>((resolve) => { release = () => resolve(true); })
      : response(cmd));
    await act(async () => { player.startServer(); });
    await wait(8000);
    expect(count('tts_server_status')).toBe(2);
    await emit('tts-server-stopped');
    await act(async () => release());
    expect(player.serverStatus).toBe('stopped');
  });

  it('pauses a failing synthesizer without telling the user the native server is down', async () => {
    let failing = true;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'tts_server_status') return true;
      if (cmd === 'tts_synthesize_batch_ws' && failing) throw new Error('Missing reference file');
      return response(cmd);
    });
    await render();
    const send = async (i: number) => {
      await act(async () => player.feedStream('Please read this complete sentence ' + i + '.', true, 'msg-' + i));
    };
    for (const i of [1, 2, 3, 4]) await send(i);
    expect(count('tts_synthesize_batch_ws')).toBe(3);
    expect(player.serverStatus).toBe('running');
    expect(player.lastError).toMatch(/reference/);
    failing = false;
    await wait(10_000);
    await send(5);
    expect(count('tts_synthesize_batch_ws')).toBe(4);
    expect(player.lastError).toBeNull();
  });

  it('clears playback controls for short utterances missed by the native 250 ms watcher, without polling when idle', async () => {
    let playing = true;
    invoke.mockImplementation(async (cmd: string) => cmd === 'tts_is_playing' ? playing : response(cmd));
    await render();
    await act(async () => player.replayText('Hi!'));
    expect(player.isPlaying).toBe(true);
    playing = false;
    await wait(1000);
    expect(player.isPlaying).toBe(false);
    await wait(10_000);
    expect(count('tts_is_playing')).toBe(2);
  });

  it('ignores a late idle reply while a newer streamed batch is playing', async () => {
    let finish!: () => void;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'tts_is_playing' && count(cmd) === 1) {
        return new Promise<boolean>((resolve) => { finish = () => resolve(false); });
      }
      if (cmd === 'tts_is_playing') return true;
      return response(cmd);
    });
    await render();
    await act(async () => player.feedStream('Read the first complete sentence.', true, 'one'));
    await act(async () => player.feedStream('Now read the next sentence.', true, 'two'));
    expect(count('tts_synthesize_batch_ws')).toBe(2);
    await act(async () => finish());
    expect(player.isPlaying).toBe(true);
    await emit('tts-playback-ended');
    expect(player.isPlaying).toBe(false);
    await wait(1000);
    expect(count('tts_is_playing')).toBe(2);
  });

  it('starts replay after native stop is confirmed even while the interrupted request has not returned', async () => {
    let failOld!: () => void;
    let stopped!: () => void;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'tts_server_status' || cmd === 'tts_is_playing') return true;
      if (cmd === 'tts_synthesize_batch_ws' && count(cmd) === 1) {
        return new Promise<void>((_, reject) => { failOld = () => reject(new Error('obsolete failure')); });
      }
      if (cmd === 'tts_stop_playback') return new Promise<void>(resolve => { stopped = resolve; });
      return response(cmd);
    });
    await render();
    await act(async () => player.feedStream('An old voice request!', false, 'old'));
    await act(async () => player.replayText('Current recording.'));
    expect(count('tts_synthesize_batch_ws')).toBe(1);
    await act(async () => stopped());
    expect(count('tts_synthesize_batch_ws')).toBe(2);
    await act(async () => failOld());
    expect(player.isPlaying).toBe(true);
    expect(player.lastError).toBeNull();
    expect(count('tts_is_playing')).toBe(1);
    await emit('tts-playback-ended');
    expect(player.isPlaying).toBe(false);
  });

  it('drops interrupted replies and waits for a pending playback reset before replay', async () => {
    let finish!: () => void;
    let cancel!: () => void;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'tts_server_status') return true;
      if (cmd === 'tts_synthesize_batch_ws' && count(cmd) === 1) {
        return new Promise<void>((_, reject) => { finish = () => reject(new Error('late failure')); });
      }
      if (cmd === 'tts_stop_playback') return new Promise<void>((resolve) => { cancel = resolve; });
      return response(cmd);
    });
    await render();
    await act(async () => player.feedStream('A long sentence that will be interrupted!', false, 'old'));
    expect(count('tts_synthesize_batch_ws')).toBe(1);
    await act(async () => player.replayText('This is a manual replay.'));
    await act(async () => finish());
    expect(player.lastError).toBeNull();
    expect(count('tts_synthesize_batch_ws')).toBe(1);
    await act(async () => cancel());
    await act(async () => player.feedStream('More text for the interrupted reply.', true, 'old'));
    expect(count('tts_synthesize_batch_ws')).toBe(2);
    const last = invoke.mock.calls.filter(([cmd]) => cmd === 'tts_synthesize_batch_ws').at(-1);
    expect(last?.[1].sentences).toEqual(['This is a manual replay.']);
  });
});
