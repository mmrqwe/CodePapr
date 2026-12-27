import { describe, expect, it, vi } from 'vitest';
import type { AgentWorkerToMainMessage } from './agentWorkerProtocol';
import { createFrameWriter, createLineReceiver } from './sidecarFrames';

function text(delta: string, requestId = 'a', type: 'content-delta' | 'reasoning-delta' = 'content-delta') {
  return { type: 'stream' as const, requestId, event: { type, delta } };
}

describe('sidecar NDJSON boundaries', () => {
  it('preserves split, consecutive, blank and partial lines without a trailing newline', () => {
    const lines: string[] = [];
    const receive = createLineReceiver(line => lines.push(line));
    const payload = JSON.stringify({ text: '图 表 🙂'.repeat(12_000) });
    for (let i = 0; i < payload.length; i += 101) receive(payload.slice(i, i + 101));
    receive('\r');
    receive('\n \n{}\n{"split":');
    expect(lines).toEqual([payload, '{}']);
    receive('true}\n');
    expect(lines[2]).toBe('{"split":true}');
  });

  it('merges only consecutive text for one request, preserving tool and cancellation order', async () => {
    const frames: AgentWorkerToMainMessage[] = [];
    const send = createFrameWriter(frame => frames.push(frame));
    const start = {
      type: 'stream', requestId: 'a',
      event: { type: 'tool-call-start', toolCallId: 't', toolName: 'read', arguments: {} },
    } as const;
    const cancelled = { type: 'cancelled', requestId: 'a' } as const;
    const one = text('1');
    send(one);
    send(text('2'));
    send(text('r', 'a', 'reasoning-delta'));
    send(text('s', 'a', 'reasoning-delta'));
    send(text('other', 'b'));
    send(start);
    send(text('尾'));
    send(cancelled);
    expect(frames).toEqual([
      text('12'), text('rs', 'a', 'reasoning-delta'), text('other', 'b'), start, text('尾'), cancelled,
    ]);
    expect(one).toEqual(text('1'));
    await Promise.resolve();
    expect(frames).toHaveLength(6);
  });

  it('flushes in the current microtask cycle and keeps merged messages within the UI limit', async () => {
    const write = vi.fn();
    const send = createFrameWriter(write);
    const full = '好'.repeat(4095);
    send(text(full));
    send(text('🙂'));
    send(text('x'));
    await Promise.resolve();
    expect(write.mock.calls.map(([frame]) => frame)).toEqual([text(full), text('🙂x')]);
    send(text('z'));
    await Promise.resolve();
    expect(write).toHaveBeenLastCalledWith(text('z'));
  });
});
