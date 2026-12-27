import { describe, expect, it, vi } from 'vitest';
import { waitForTask, yieldToMainThread } from './taskScheduling';

describe('yieldToMainThread', () => {
  it('resolves on a later turn so the UI can paint before more work runs', async () => {
    vi.useFakeTimers();

    const order: string[] = [];
    const promise = yieldToMainThread().then(() => {
      order.push('yielded');
    });

    order.push('sync');
    expect(order).toEqual(['sync']);

    await vi.runAllTimersAsync();
    await promise;

    expect(order).toEqual(['sync', 'yielded']);
    vi.useRealTimers();
  });

  it('does not wait forever for a suspended paint callback', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    vi.stubGlobal('window', { requestAnimationFrame: () => 9, cancelAnimationFrame: cancel });
    try {
      const pending = yieldToMainThread();
      await vi.advanceTimersByTimeAsync(30);
      expect(cancel).toHaveBeenCalledWith(9);
      await pending;
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('waitForTask', () => {
  it('does not dispatch when already cancelled and removes listeners after failure', async () => {
    const active = new AbortController();
    const removed = vi.spyOn(active.signal, 'removeEventListener');
    const task = vi.fn(() => { throw new Error('invalid input'); });
    try {
      await expect(waitForTask(task, active.signal, 3000)).rejects.toThrow('invalid input');
      expect(removed).toHaveBeenCalledOnce();
      active.abort();
      await expect(waitForTask(task, active.signal)).rejects.toMatchObject({ name: 'AbortError' });
      expect(task).toHaveBeenCalledOnce();
    } finally {
      removed.mockRestore();
    }
  });
});
