import { describe, expect, it, vi } from 'vitest';
import type { IMessage } from '@codepapr/types';
import { RuntimeChatHistory } from './runtimeChatHistory';

const row = (id: string): IMessage => ({ id, role: 'user', content: id, timestamp: 1 });

describe('runtime chat history', () => {
  it('reuses verified rows, discards an abandoned tail and only appends the delta once', async () => {
    const history = new RuntimeChatHistory(vi.fn());
    const initial = history.reserve({ sessionId: 's', messages: [row('base')] })!;
    const incrementalSync = {
      expectedBaseLength: 1, prefixHash: initial.log.computeHash(), newMessages: [row('next')],
    };
    await initial.log.append(row('abandoned'));
    initial.release();
    const resumed = history.reserve({ sessionId: 's', messages: [], incrementalSync })!;
    expect(resumed.log).toBe(initial.log);
    await resumed.log.appendBatch(resumed.additions!);
    expect(resumed.log.getAllMessages()).toEqual([row('base'), row('next')]);
    resumed.release();
  });

  it('preserves a newer writer when an abandoned turn times out and eventually rejects', async () => {
    const history = new RuntimeChatHistory(vi.fn());
    const prior = history.reserve({ sessionId: 's', messages: [row('base')] })!;
    const retry = {
      sessionId: 's', messages: [],
      incrementalSync: { expectedBaseLength: 1, prefixHash: prior.log.computeHash(), newMessages: [] },
    };
    let reject!: (error: Error) => void;
    const unfinished = new Promise<void>((_, fail) => { reject = fail; });
    prior.release(unfinished);
    const current = history.reserve(retry)!;
    expect(current.log).not.toBe(prior.log);
    prior.invalidate();
    await prior.log.append(row('late'));
    reject(new Error('stopped'));
    await unfinished.catch(() => {});
    expect(current.log.getAllMessages()).toEqual([row('base')]);
    current.release();
    expect(history.reserve(retry)?.log).toBe(current.log);
  });

  it('drops an invalidated or evicted history and keeps runtimes independent', () => {
    const history = new RuntimeChatHistory(vi.fn());
    const other = new RuntimeChatHistory(vi.fn());
    const base = history.reserve({ sessionId: 's', messages: [row('base')] })!;
    const retry = {
      sessionId: 's', messages: [],
      incrementalSync: { expectedBaseLength: 1, prefixHash: base.log.computeHash(), newMessages: [] },
    };
    base.release();
    expect(other.reserve(retry)).toBeUndefined();
    for (let i = 0; i < 8; i++) history.reserve({ sessionId: String(i), messages: [] })!.release();
    expect(history.reserve(retry)).toBeUndefined();
    const replacement = history.reserve({ sessionId: 's', messages: [row('base')] })!;
    replacement.invalidate();
    replacement.release();
    expect(history.reserve(retry)).toBeUndefined();
  });

  it('uses the full response as-is after an equal-length prefix mismatch', async () => {
    const post = vi.fn();
    const history = new RuntimeChatHistory(post);
    history.reserve({ sessionId: 's', messages: [row('old')] })!.release();
    const payload = {
      sessionId: 's', requestId: 'retry', messages: [],
      incrementalSync: { expectedBaseLength: 1, prefixHash: 'new', newMessages: [row('extra')] },
    };
    expect(history.reserve(payload)).toBeUndefined();
    const restored = history.resync(payload, new AbortController().signal, 1000);
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'sync-mismatch', requestId: 'retry', sessionId: 's' });
    history.accept({
      type: 'full-sync-response', sessionId: 's', requestId: 'retry', messages: [row('new'), row('extra')],
    });
    const next = await restored;
    expect(next.log.getAllMessages()).toEqual([row('new'), row('extra')]);
    expect(next.additions).toBeUndefined();
    next.release();
  });
});
