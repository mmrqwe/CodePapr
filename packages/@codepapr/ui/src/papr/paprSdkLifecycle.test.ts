// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const source = readFileSync(resolve(__dirname, '../../src-tauri/resources/papr-sdk.js'), 'utf8');
type Run = Promise<unknown> & { reqId: string };
interface Sdk {
  agent: { run: (options: { agent: string; task: string }, progress?: (e: unknown) => void) => Run };
  db: { keys: () => Run };
  app: { theme: () => string | null; onThemeChange: (fn: (mode: string) => void) => () => void };
  window: { onBounds: (fn: () => void) => () => void };
  events: { on: (channel: string, fn: () => void) => () => void };
}

interface Message {
  type: string;
  reqId?: string;
  documentId?: string;
  payload?: unknown;
}

function fixture() {
  // Give each SDK its own document, listeners, pending table and console.
  const sent: Message[] = [];
  const parent = { postMessage: vi.fn((message: Message) => { sent.push(message); }) };
  const page = Object.assign(new EventTarget(), { parent, console: {}, papr: undefined as Sdk | undefined });
  const doc = document.implementation.createHTMLDocument('notes');
  new Function('window', 'document', 'crypto', source)(page, doc, crypto);
  const deliver = (message: Record<string, unknown>) => {
    const event = new MessageEvent('message', { data: { __papr: true, ...message } });
    Object.defineProperty(event, 'source', { value: parent });
    page.dispatchEvent(event);
  };
  const run = (onProgress?: (e: unknown) => void) => page.papr!.agent.run({ agent: 'notes', task: 'summarize' }, onProgress);
  return { sdk: page.papr!, parent, page, deliver, run, sent };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it('identifies one SDK document and keeps responses from legacy bridges working', async () => {
  const { sdk, sent, deliver } = fixture();
  const pending = sdk.db.keys();
  expect(sent[0]).toMatchObject({ type: 'papr://app-ready', documentId: expect.any(String) });
  expect(sent[1].documentId).toBe(sent[0].documentId);
  expect(fixture().sent[0].documentId).not.toBe(sent[0].documentId);
  deliver({ reqId: pending.reqId, documentId: 'previous', result: 'stale' });
  deliver({ reqId: pending.reqId, result: ['current'] });
  await expect(pending).resolves.toEqual(['current']);
  expect(vi.getTimerCount()).toBe(0);
});

it('honours longer tool idle windows, pauses during approval, then resumes on progress', async () => {
  const { run, deliver } = fixture();
  const progress = vi.fn();
  const pending = run(progress);
  const reqId = pending.reqId;
  const assertion = expect(pending).resolves.toEqual({ content: 'done' });
  const idle = (waiting: boolean) => deliver({
    type: 'papr://agent.idle', payload: { reqId, idleTimeoutMs: 630_000, waiting },
  });
  idle(false);
  await vi.advanceTimersByTimeAsync(500_000);
  idle(true);
  await vi.advanceTimersByTimeAsync(900_000);
  idle(false);
  await vi.advanceTimersByTimeAsync(500_000);
  deliver({ type: 'stream', reqId, event: { delta: 'hello' } });
  await vi.advanceTimersByTimeAsync(500_000);
  deliver({ reqId, result: { content: 'done' } });
  await assertion;
  expect(progress).toHaveBeenCalledExactlyOnceWith({ delta: 'hello' });
  expect(vi.getTimerCount()).toBe(0);
});

it('restores the ordinary idle limit after a long command completes', async () => {
  const { run, sent, deliver } = fixture();
  const pending = run();
  const reqId = pending.reqId;
  const failure = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
  const idle = (idleTimeoutMs: number) => deliver({ type: 'papr://agent.idle', payload: { reqId, idleTimeoutMs } });
  idle(645_000);
  await vi.advanceTimersByTimeAsync(600_000);
  idle(300_000);
  await vi.advanceTimersByTimeAsync(299_999);
  expect(sent.some(m => m.type === 'papr://agent.cancel')).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await failure;
  expect(sent.filter(m => m.type === 'papr://agent.cancel')).toMatchObject([{ payload: { reqId } }]);
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels only the silent agent request at the legacy idle limit', async () => {
  const { run, sent, deliver } = fixture();
  const slow = run();
  const active = run();
  const failure = expect(slow).rejects.toMatchObject({ code: 'TIMEOUT' });
  await vi.advanceTimersByTimeAsync(290_000);
  deliver({ type: 'stream', reqId: active.reqId, event: 'working' });
  await vi.advanceTimersByTimeAsync(10_000);
  await failure;
  expect(sent.filter(m => m.type === 'papr://agent.cancel')).toMatchObject([{ payload: { reqId: slow.reqId } }]);
  deliver({ reqId: active.reqId, result: 'ready' });
  await expect(active).resolves.toBe('ready');
  expect(vi.getTimerCount()).toBe(0);
});

it('drops rejected postMessage entries so that late stream events cannot revive the timer', async () => {
  const { parent, run, deliver } = fixture();
  parent.postMessage.mockImplementationOnce(() => { throw new Error('cannot clone'); });
  const pending = run();
  await expect(pending).rejects.toThrow('cannot clone');
  deliver({ type: 'stream', reqId: pending.reqId, event: {} });
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels pending agent requests when navigating away from the document', async () => {
  const { run, page, sent } = fixture();
  const pending = run();
  page.dispatchEvent(new Event('pagehide'));
  expect(sent.filter(m => m.type === 'papr://agent.cancel')).toMatchObject([{ payload: { reqId: pending.reqId } }]);
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(vi.getTimerCount()).toBe(0);
});

it('renews the handshake when navigating back to a cached document with a suspended run', async () => {
  const { run, page, sent, deliver, sdk } = fixture();
  const pending = run();
  const cancelled = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  deliver({ type: 'papr://agent.idle', payload: { reqId: pending.reqId, waiting: true } });
  page.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  page.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  expect(sent.map(message => message.type)).toEqual([
    'papr://app-ready', 'papr://agent.run', 'papr://agent.cancel', 'papr://app-ready',
  ]);
  await cancelled;
  const restored = sdk.db.keys();
  expect(sent.at(-1)?.documentId).toBe(sent.at(-2)?.documentId);
  deliver({ reqId: restored.reqId, documentId: sent.at(-1)?.documentId, result: ['restored'] });
  await expect(restored).resolves.toEqual(['restored']);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the app.theme() state key and supplies a consistent mode to subscribers', () => {
  const { sdk, deliver } = fixture();
  deliver({ type: 'papr://theme', payload: { theme: 'nord', mode: 'dark' } });
  expect(sdk.app.theme()).toBe('nord|dark');
  const observer = vi.fn();
  sdk.app.onThemeChange(observer);
  deliver({ type: 'papr://theme', payload: { theme: 'paper-light', mode: 'light' } });
  expect(observer.mock.calls).toEqual([['dark'], ['light']]);
});

it.each(['app', 'theme', 'bounds'])('does not skip the next %s listener if the current one unsubscribes', kind => {
  const { sdk, deliver } = fixture();
  const on = (cb: () => void) => kind === 'app' ? sdk.events.on('cards', cb)
    : kind === 'theme' ? sdk.app.onThemeChange(cb) : sdk.window.onBounds(cb);
  const type = kind === 'app' ? 'papr://event' : kind === 'theme' ? 'papr://theme' : 'papr://window.bounds';
  const off = on(() => off());
  const second = vi.fn();
  on(second);
  deliver({ type, payload: { channel: 'cards', mode: 'dark', seq: 1 } });
  expect(second).toHaveBeenCalledOnce();
});
