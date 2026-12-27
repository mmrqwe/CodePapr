import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256, sortedStringify } from '@codepapr/common';
import { describeBatch } from './messageBatchDigest';
import { createBatchEncoder } from './messageBatchEncoding';
import { rememberLoadedMessageBatch, saveMessageBatch, type ProjectMessage } from './projectStorage';
import type { BatchReply, BatchRequest } from './messageBatch.worker';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
const session = { id: 's', name: 'Review', model: 'demo', provider: 'local', createdAt: 1 };
const large = (id: string): ProjectMessage[] => [{
  id, role: 'user', timestamp: 1, content: ('补充内容 ' + id + ' 🎉\n').repeat(20000),
}];

class TestWorker {
  static instances: TestWorker[] = [];
  requests: BatchRequest[] = [];
  constructor() { TestWorker.instances.push(this); }
  onmessage!: (event: { data: BatchReply }) => void;
  onerror!: (event: { preventDefault: () => void }) => void;
  terminate = vi.fn();
  postMessage = (job: BatchRequest) => { this.requests.push(job); };
  finish(index: number) {
    const { id, json, save } = this.requests[index];
    const canonical = sortedStringify(JSON.parse(json));
    this.onmessage({ data: { id, hash: sha256(canonical), canonical: save ? canonical : undefined } });
  }
}

afterEach(() => {
  if (vi.isFakeTimers()) {
    vi.advanceTimersByTime(30000);
    vi.useRealTimers();
  }
  TestWorker.instances = [];
  invoke.mockReset();
  vi.unstubAllGlobals();
});

describe('large conversation serialization', () => {
  it('matches the existing wire format across appends, streaming edits, replaced prefixes, resets and workspace switches', () => {
    const encode = createBatchEncoder();
    const nested = JSON.parse('{"z":[{"3":4,"b":null,"a":1}],"__proto__":{"z":1,"a":2},"a":"\\""}');
    const rows: Array<Record<string, unknown>> = [];
    const check = () => expect(encode(JSON.stringify(rows))).toBe(sortedStringify(rows));
    check();
    for (let i = 0; i < 30; i++) {
      rows.push({ timestamp: i, id: 'msg' + i, content: ['中文', '🐱', '],{"id":1}', '\ud800'][i % 4], nested });
      check();
      rows[i].content += ' ...';
      check();
      if (i && i % 4 === 0) { rows[0].content = 'replaced' + i; check(); }
    }
    rows.splice(4);
    check();
    rows.reverse();
    check();
    rows.length = 0;
    check();
  });

  it('keeps out-of-order worker replies separate, reuses a pending load, and shuts down after the burst', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', TestWorker);
    const a = large('one');
    const b = large('two');
    rememberLoadedMessageBatch('/a', 's', a, 'read');
    const same = saveMessageBatch('/a', session, a);
    const other = saveMessageBatch('/b', session, b);
    const worker = TestWorker.instances[0];
    expect(worker.requests.map((item) => item.save)).toEqual([false, true]);
    invoke.mockResolvedValue({ revision: 'written' });
    const expectedWire = sortedStringify(b);
    b[0].content += 'new';
    worker.finish(1);
    await expect(other).resolves.toEqual({ revision: 'written', changed: true });
    worker.finish(0);
    await expect(same).resolves.toEqual({ revision: 'read', changed: false });
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0][1].messagesJson).toBe(expectedWire);
    expect(worker.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(8000);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it.each(['timeout', 'crash', 'malformed', 'unsupported'])('recomputes the captured content on %s', async (failure) => {
    vi.useFakeTimers();
    vi.stubGlobal('crypto', undefined);
    vi.stubGlobal('Worker', failure === 'unsupported' ? class { constructor() { throw new Error('unavailable'); } } : TestWorker);
    const history = large(failure);
    const canonical = sortedStringify(history);
    const pending = describeBatch(history, history, 'save');
    history[0].content += ' more';
    const worker = TestWorker.instances[0];
    if (failure === 'timeout') vi.advanceTimersByTime(3000);
    if (failure === 'crash') worker.onerror({ preventDefault: vi.fn() });
    if (failure === 'malformed') worker.onmessage({ data: { id: worker.requests[0].id, hash: '' } });
    expect(await pending).toMatchObject({ hash: sha256(canonical), canonical });
  });
});
