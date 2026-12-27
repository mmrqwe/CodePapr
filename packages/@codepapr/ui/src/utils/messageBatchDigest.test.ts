import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256, sortedStringify } from '@codepapr/common';
import { describeBatch } from './messageBatchDigest';
import { rememberLoadedMessageBatch, saveMessageBatch, type ProjectMessage } from './projectStorage';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const session = { id: 'test', name: 'Conversation', model: 'demo', provider: 'local', createdAt: 1 };
const history = (): ProjectMessage[] => [{
  timestamp: 4, id: 'first', content: '中文 🎉 '.repeat(28_000), role: 'user',
}];

afterEach(() => {
  invoke.mockReset();
  vi.unstubAllGlobals();
});

describe('saving long conversations', () => {
  it('sends the exact pre-yield snapshot and notices in-place edits to the same array', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const messages = history();
    const canonical = sortedStringify(messages);
    invoke.mockResolvedValue({ revision: 'first-revision' });
    const pending = saveMessageBatch('/stable', session, messages);
    expect(invoke).not.toHaveBeenCalled();
    messages[0].content += 'edited';
    await pending;
    expect(invoke.mock.calls[0][1].messagesJson).toBe(canonical);
    await saveMessageBatch('/stable', session, messages);
    expect(invoke.mock.calls[1][1].messagesJson).toBe(sortedStringify(messages));
    expect(invoke.mock.calls[1][1].expectedRevision).toBe('first-revision');
  });

  it('respects a newer accepted history while native digesting yields', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const messages = history();
    const pending = saveMessageBatch('/reloaded', session, messages);
    rememberLoadedMessageBatch('/reloaded', session.id, [], 'new-revision');
    await expect(pending).rejects.toThrow('session-history-conflict');
    expect(invoke).not.toHaveBeenCalled();
    await expect(saveMessageBatch('/reloaded', session, [])).resolves.toEqual({
      changed: false, revision: 'new-revision',
    });
  });

  it('compares equal across reordered keys, synchronous loads and native saves', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const messages = history();
    const [{ content, timestamp, id, role }] = messages;
    const reordered = [{ id, role, timestamp, content }];
    rememberLoadedMessageBatch('/order', session.id, messages, 'same');
    await expect(saveMessageBatch('/order', session, reordered))
      .resolves.toEqual({ changed: false, revision: 'same' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps the same revision comparison if native digest is unavailable or fails', async () => {
    const digest = vi.fn().mockRejectedValue(new Error('disabled'));
    for (const crypto of [undefined, { subtle: { digest } }]) {
      vi.stubGlobal('crypto', crypto);
      const messages = history();
      const result = await describeBatch(messages, messages, 'save');
      expect(result.hash).toBe(sha256(sortedStringify(messages)));
    }
    expect(digest).toHaveBeenCalledTimes(1);
  });
});
