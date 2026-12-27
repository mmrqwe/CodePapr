import { invoke } from '@tauri-apps/api/core';
import { afterEach, expect, it, vi } from 'vitest';
import { createProjectGraphSummaryReader } from './projectGraphSummary';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./promptBuilders', () => ({ buildProjectGraphBootstrapSummary: () => 'summary' }));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('shares a pending graph read but cancels each waiter independently', async () => {
  let finish!: (raw: string) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
  const read = createProjectGraphSummaryReader('/project', 'en', 30_000);
  const controller = new AbortController();
  const first = read(controller.signal);
  const second = read();
  controller.abort();
  await expect(first).rejects.toMatchObject({ name: 'AbortError' });
  finish('{"projectGraph":{}}');
  expect(await second).toBe('summary');
  expect(await read()).toBe('summary');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('does not block subagents on a stalled, missing, or malformed graph cache', async () => {
  vi.useFakeTimers();
  vi.mocked(invoke)
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce('invalid');
  const read = createProjectGraphSummaryReader('/one', 'en', 100);
  const result = read();
  await vi.advanceTimersByTimeAsync(100);
  expect(await result).toBeUndefined();
  expect(await read()).toBeUndefined();
  expect(await createProjectGraphSummaryReader('/two', 'en', 100)()).toBeUndefined();
  expect(await createProjectGraphSummaryReader('/three', 'en', 100)()).toBeUndefined();
  expect(invoke).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});
