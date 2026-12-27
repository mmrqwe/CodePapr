import { describe, expect, it, vi } from 'vitest';
import { createTaskSlot, TASK_PARALLEL_CONCURRENCY } from '../src/agent/taskSlot';

describe('createTaskSlot', () => {
  it('passes a released slot through expired waiters without starting them or losing a live waiter', async () => {
    vi.useFakeTimers();
    try {
      const slot = createTaskSlot(1);
      let release!: () => void;
      const running = slot.withTaskSlot(() => new Promise<void>(resolve => { release = resolve; }));
      const expired = vi.fn(async () => 'late');
      const skipped = Array.from({ length: 50 }, () => slot.withTaskSlot(expired, undefined, 200));
      const survivor = slot.withTaskSlot(async () => 'on time', undefined, 201);
      const legacy = slot.withTaskSlot(async () => 'no deadline');
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(200);
      release();
      await running;
      const settled = await Promise.allSettled(skipped);
      expect(await survivor).toBe('on time');
      expect(await legacy).toBe('no deadline');
      expect(expired).not.toHaveBeenCalled();
      expect(settled.every(item => item.status === 'rejected' && item.reason.message.includes('超时'))).toBe(true);
      expect(slot.activeCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps concurrent executions at the given limit', async () => {
    const slot = createTaskSlot(4);
    let active = 0;
    let peak = 0;
    const jobs = Array.from({ length: 5 }, async () => {
      await slot.withTaskSlot(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active -= 1;
      });
    });
    await Promise.all(jobs);
    expect(peak).toBe(4);
    expect(TASK_PARALLEL_CONCURRENCY).toBe(4);
  });

  it('removes an aborted waiter before the active task finishes and does not start it later', async () => {
    const slot = createTaskSlot(1);
    const signal = new AbortController();
    let release!: () => void;
    const running = slot.withTaskSlot(() => new Promise<void>(resolve => { release = resolve; }));
    const cancelled = vi.fn(async () => 'cancelled');
    const settled = vi.fn();
    const waiting = slot.withTaskSlot(cancelled, signal.signal).then(settled, settled);
    const next = slot.withTaskSlot(async () => 'next');
    signal.abort();
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
      expect(slot.activeCount()).toBe(1);
    } finally {
      release();
      await Promise.all([running, waiting, next]);
    }
    expect(cancelled).not.toHaveBeenCalled();
    expect(await next).toBe('next');
    expect(slot.activeCount()).toBe(0);
  });

  it.each([undefined, 0])('gives cancellation precedence at slot handoff (queue budget %s)', async budget => {
    const slot = createTaskSlot(1);
    const controller = new AbortController();
    const active = slot.withTaskSlot(async () => undefined);
    const skipped = vi.fn(async () => undefined);
    const waiting = slot.withTaskSlot(skipped, controller.signal, budget);
    const next = slot.withTaskSlot(async () => 'done');
    queueMicrotask(() => controller.abort());
    await active;
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    await expect(slot.withTaskSlot(skipped, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await next).toBe('done');
    expect(skipped).not.toHaveBeenCalled();
    expect(slot.activeCount()).toBe(0);
  });
});
