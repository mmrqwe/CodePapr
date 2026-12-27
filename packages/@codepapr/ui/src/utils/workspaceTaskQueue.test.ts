import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enqueueListFiles, enqueueReadFile, enqueueRunCommand } from './workspaceTaskQueue';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const read = (signal?: AbortSignal) => enqueueReadFile('/project', 'a.txt', 100, signal);
const result = (value: unknown, id = 42, type = 'readFile') => ({
  done: true, result: { id, type, result: value },
});

beforeEach(() => {
  vi.useFakeTimers();
  rpc.mockReset();
});

afterEach(() => { vi.useRealTimers(); });

describe('workspace task queue', () => {
  it('decodes the Rust Result envelope and returns the inner file', async () => {
    rpc.mockResolvedValueOnce(42).mockResolvedValueOnce(result({ Ok: { content: 'text' } }));
    await expect(read()).resolves.toEqual({ content: 'text' });
  });

  it('surfaces task errors without repeating the request or disabling the queue', async () => {
    rpc.mockResolvedValueOnce(42).mockResolvedValueOnce(result({ Err: 'file was removed' }));
    await expect(read()).rejects.toThrow('file was removed');
    rpc.mockResolvedValueOnce(43).mockResolvedValueOnce(result({ Ok: { entries: [] } }, 43, 'listFiles'));
    await expect(enqueueListFiles('/project', 2)).resolves.toEqual({ entries: [] });
    expect(rpc).toHaveBeenCalledTimes(4);
  });

  it('rejects stale results from another id or operation', async () => {
    for (const stale of [result({ Ok: {} }, 22), result({ Ok: {} }, 42, 'runCommand')]) {
      rpc.mockResolvedValueOnce(42).mockResolvedValueOnce(stale);
      await expect(read()).rejects.toThrow();
    }
  });

  it('does not enqueue after cancellation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('cancels an id returned after abort without falling back to a second read', async () => {
    const controller = new AbortController();
    rpc.mockResolvedValueOnce(42).mockResolvedValue(true);
    const pending = read(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenCalledWith('cancel_workspace_task', { taskId: 42 });
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('cancels a command immediately even while the poll IPC is stalled', async () => {
    const controller = new AbortController();
    rpc.mockResolvedValueOnce(42).mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(true);
    const pending = enqueueRunCommand('/project', 'node', [], 30, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(rpc).toHaveBeenCalledWith('cancel_workspace_task', { taskId: 42 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows the requested command timeout and returns the host exit status', async () => {
    rpc.mockImplementation(async (name) => {
      if (name === 'enqueue_workspace_task') return 42;
      if (name === 'poll_workspace_task') {
        return Date.now() - start >= 9_000
          ? result({ Ok: { status: 2 } }, 42, 'runCommand') : { done: false, result: null };
      }
      throw new Error('Unexpected command retry');
    });
    const start = Date.now();
    const pending = expect(enqueueRunCommand('/project', 'node', [], 30)).resolves.toEqual({ status: 2 });
    await vi.advanceTimersByTimeAsync(9_200);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds a hung poll, releases the host task and never replays the operation', async () => {
    rpc.mockResolvedValueOnce(42).mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(true);
    const pending = expect(read()).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(9_000);
    await pending;
    expect(rpc).toHaveBeenCalledWith('cancel_workspace_task', { taskId: 42 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('only falls back on a known missing queue command', async () => {
    rpc.mockRejectedValueOnce(new Error('Command enqueue_workspace_task not found'))
      .mockResolvedValueOnce({ content: 'legacy' });
    await expect(read()).resolves.toEqual({ content: 'legacy' });
    expect(rpc).toHaveBeenCalledWith('read_text_file', expect.objectContaining({ relativePath: 'a.txt' }));
    rpc.mockRejectedValueOnce(new Error('lost connection'));
    await expect(enqueueRunCommand('/project', 'node', [], 30)).rejects.toThrow('lost connection');
    expect(rpc).toHaveBeenCalledTimes(3);
  });

  it('cancels an accepted job on a broken poll instead of retrying commands', async () => {
    rpc.mockResolvedValueOnce(42).mockRejectedValueOnce(new Error('lost poll')).mockResolvedValue(true);
    await expect(enqueueRunCommand('/project', 'node', [], 30)).rejects.toThrow('lost poll');
    expect(rpc.mock.calls.map(([method]) => method)).toEqual([
      'enqueue_workspace_task', 'poll_workspace_task', 'cancel_workspace_task',
    ]);
  });

  it('reclaims a delayed enqueue response even after the timer fired', async () => {
    let accept!: (id: number) => void;
    rpc.mockReturnValueOnce(new Promise<number>((resolve) => { accept = resolve; })).mockResolvedValue(true);
    const pending = expect(read()).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(8_001);
    await pending;
    accept(101);
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc).toHaveBeenLastCalledWith('cancel_workspace_task', { taskId: 101 });
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
