import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAgentStore } from '../agentStore';
import { waitForAllProjectStateSaves } from '../../utils/projectStorage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const send = vi.fn(async () => true);
const start = () => set({ isLoading: true, loadingSessionId: 'a' });
const finish = () => set({ isLoading: false, loadingSessionId: null });
const add = (text: string) => get().queueMessage('a', text, text, 'agent');
const queued = () => get().queuedMessages.a?.map(({ taskText }) => taskText) ?? [];

beforeEach(() => {
  send.mockReset();
  set({
    ...useAgentStore.getInitialState(),
    sessions: ['a', 'b'].map((id) => ({
      id, name: id, provider: 'deepseek' as const, model: 'fixture', createdAt: 1, updatedAt: 1,
    })),
    sessionMessages: { a: [], b: [] }, activeSessionId: 'a', sendMessage: send,
  });
  start();
  add('one');
  add('two');
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

describe('queued follow-ups', () => {
  it('shares one byte budget across queues, counts text and image data, and releases it on removal', () => {
    get().clearQueuedMessages('a');
    const image = { mediaType: 'image/png', data: 'A'.repeat(8 * 1024 * 1024) };
    const batch = Array.from({ length: 8 }, () => image);
    const queue = (id: string) => get().queueMessage(id, '', 'images', 'agent', batch);
    expect(queue('a')).toBe(true);
    expect(queue('b')).toBe(true);
    expect(queue('a')).toBe(true);
    expect(queue('b')).toBe(true);
    expect(queue('a')).toBe(false);
    expect(add('even a short message')).toBe(false);
    expect(get().queuedMessages.a).toHaveLength(2);
    get().removeQueuedMessage(get().queuedMessages.b[0].id);
    expect(add('another message')).toBe(true);
    expect(queue('b')).toBe(false);
    get().clearQueuedMessages('a');
    expect(queue('b')).toBe(true);
  });

  it('stops without immediately launching another turn and resumes only on request', async () => {
    get().cancelMessage();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(queued()).toEqual(['one', 'two']);
    expect(get().queuedMessages.a[0].paused).toBe(true);
    set({ activeSessionId: 'b' });
    set({ activeSessionId: 'a' });
    await flush();
    expect(send).not.toHaveBeenCalled();
    get().setQueuePaused('a', false);
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(queued()).toEqual(['two']);
  });

  it('carries a manual pause across new entries, removal, and asynchronous endings', async () => {
    finish();
    get().setQueuePaused('a', true);
    add('three');
    for (const { id } of get().queuedMessages.a.slice(0, 2)) get().removeQueuedMessage(id);
    start();
    finish();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(queued()).toEqual(['three']);
    expect(get().queuedMessages.a[0].paused).toBe(true);
    get().setQueuePaused('a', false);
    get().setQueuePaused('a', false);
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(queued()).toEqual([]);
  });

  it('does not start the next task while the first is being rejected', async () => {
    send.mockImplementationOnce(async () => {
      start();
      finish();
      await flush();
      return false;
    });
    finish();
    await flush();
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(queued()).toEqual(['one', 'two']);
    expect(get().queuedMessages.a.every((task) => task.paused)).toBe(true);
  });

  it('remembers a selection while a different session is still running', async () => {
    set({ activeSessionId: 'b', loadingSessionId: 'b' });
    set({ activeSessionId: 'a' });
    await flush();
    expect(send).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('one', 'one', 'agent', undefined, undefined);
    expect(queued()).toEqual(['two']);
  });

  it('does not resume an abandoned, replaced or paused selection', async () => {
    set({ activeSessionId: 'b', loadingSessionId: 'b' });
    set({ activeSessionId: 'a' });
    get().setQueuePaused('a', true);
    finish();
    await flush();
    expect(send).not.toHaveBeenCalled();
    set({ activeSessionId: 'b', isLoading: true, loadingSessionId: 'b' });
    get().setQueuePaused('a', false);
    set({ activeSessionId: 'a' });
    get().clearQueuedMessages('a');
    add('replacement');
    finish();
    await flush();
    expect(send).not.toHaveBeenCalled();
    expect(queued()).toEqual(['replacement']);
  });

  it('retains a thrown submission once and waits for an explicit retry', async () => {
    send.mockRejectedValueOnce(new Error('submission unavailable'));
    finish();
    await flush();
    expect(queued()).toEqual(['one', 'two']);
    expect(get().queuedMessages.a[0].paused).toBe(true);
    get().setQueuePaused('a', false);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(queued()).toEqual(['two']);
  });

  it('honors an explicit queue clear even when a late rejection arrives', async () => {
    let finishSending!: (accepted: boolean) => void;
    send.mockImplementationOnce(() => new Promise((resolve) => { finishSending = resolve; }));
    finish();
    await flush();
    get().clearQueuedMessages('a');
    add('fresh');
    finishSending(false);
    await flush();
    expect(queued()).toEqual(['fresh']);
    expect(get().queuedMessages.a[0].paused).toBeFalsy();
  });

  it('does not resurrect a task after fast deletion and restoration with the same ID', async () => {
    let finishSending!: (accepted: boolean) => void;
    send.mockImplementationOnce(() => new Promise((resolve) => { finishSending = resolve; }));
    finish();
    await flush();
    const sessions = get().sessions;
    set({ activeSessionId: 'b', sessions: sessions.slice(1), queuedMessages: {} });
    set({ activeSessionId: 'a', sessions });
    finishSending(false);
    await flush();
    expect(queued()).toEqual([]);
  });
});
