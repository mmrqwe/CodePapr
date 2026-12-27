import { describe, expect, it, vi } from 'vitest';
import { ClaudeProvider } from '../src/providers/ClaudeProvider';
import { DeepSeekProvider } from '../src/providers/DeepSeekProvider';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const request = { model: 'fixture', messages: [] };
const data = (value: unknown) => 'data: ' + JSON.stringify(value) + '\n\n';
const done = 'data: [DONE]\n\n';
const first = '{"relativePath":"draft.txt","content":"before';
const last = 'after"}';

it('keeps reasoning and content character boundaries separate across a restart', async () => {
  const frame = (delta: Record<string, string>) => data({ choices: [{ index: 0, delta }] });
  const abandoned = frame({ reasoning_content: '\ud800', content: '\ud800' });
  const resumed = frame({ content: 'a\ud83e' }) + frame({ reasoning_content: 'b\ud834' })
    + frame({ content: '\udd8a' }) + frame({ reasoning_content: '\udd1e' }) + done;
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(abandoned))
    .mockResolvedValueOnce(new Response(resumed));
  const provider = new OpenAIProvider({ apiKey: 'fixture', fetchFn, streamRetryDelayMs: () => 0 });
  const events: string[][] = [];
  await provider.streamChat(request, event => {
    if (event.type === 'content-delta' || event.type === 'reasoning-delta') events.push([event.type, event.delta]);
    if (event.type === 'stream-restart') events.push(['restart']);
  });
  expect(events).toEqual([
    ['restart'], ['content-delta', 'a'], ['reasoning-delta', 'b'], ['content-delta', '🦊'], ['reasoning-delta', '𝄞'],
  ]);
});

function chatFragment(index: number, args: string, start = false) {
  return data({ choices: [{ index: 0, delta: { tool_calls: [{
    index, ...(start ? { id: 'write-' + index } : {}),
    function: { ...(start ? { name: 'write' } : {}), arguments: args },
  }] } }] });
}
const chat = {
  start: (index: number) => chatFragment(index, '', true),
  fragment: chatFragment,
  text: (content: string) => data({ choices: [{ index: 0, delta: { content } }] }),
  end: done,
};
const cases = [
  { Provider: OpenAIProvider, ...chat },
  { Provider: DeepSeekProvider, ...chat },
  {
    Provider: ClaudeProvider,
    text: (text: string) => data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
    start: (index: number) => data({ type: 'content_block_start', index,
      content_block: { type: 'tool_use', id: 'write-' + index, name: 'write', input: {} } }),
    fragment: (index: number, partial_json: string) => data({
      type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json },
    }),
    end: data({ type: 'message_stop' }),
  },
  {
    Provider: ResponseProvider,
    text: (delta: string) => data({ type: 'response.output_text.delta', delta }),
    start: (index: number) => data({ type: 'response.output_item.added',
      item: { type: 'function_call', call_id: 'write-' + index, name: 'write' } }),
    fragment: (index: number, delta: string) => data({
      type: 'response.function_call_arguments.delta', call_id: 'write-' + index, delta,
    }),
    end: data({ type: 'response.completed', response: { status: 'completed' } }),
  },
];

for (const { Provider, start, fragment, text, end } of cases) {
  describe(Provider.name + ' streamed tools', () => {
    function stream(body: BodyInit, retry?: BodyInit) {
      let attempt = 0;
      const fetchFn = vi.fn(async () => new Response(attempt++ ? retry ?? body : body, {
        headers: { 'Content-Type': 'text/event-stream' },
      }));
      const provider = new Provider({
        apiKey: 'fixture', fetchFn, streamMaxRetries: 1, streamRetryDelayMs: () => 0,
      });
      const deltas: string[] = [];
      const result = provider.streamChat(request, (event) => {
        if (event.type === 'content-delta') deltas.push(event.delta);
      });
      return { fetchFn, result, deltas };
    }

    const prefix = start(0) + fragment(0, '{}') + start(1) + fragment(1, first);
    const suffix = fragment(1, last) + end;

    it('rejects the batch if a JSON frame inside the arguments is damaged', async () => {
      const corruption = fragment(1, 'missing payload').slice(0, -3) + '\n\n';
      const { result, fetchFn } = stream(prefix + corruption + suffix);
      await expect(result).rejects.toMatchObject({ retriable: false, message: expect.stringMatching(/tool|工具/i) });
      expect(fetchFn).toHaveBeenCalledOnce();
    });

    it('rejects a damaged first tool declaration even before another complete call', async () => {
      const { result } = stream(start(0).slice(0, -3) + '\n\n' + start(1) + fragment(1, '{}') + end);
      await expect(result).rejects.toMatchObject({ retriable: false });
    });

    it('discards all calls from an interrupted response before retrying', async () => {
      const { result, fetchFn } = stream(prefix, start(2) + fragment(2, '{"ok":true}') + end);
      expect((await result).choices[0]?.message.toolCalls).toEqual([
        { id: 'write-2', name: 'write', arguments: { ok: true } },
      ]);
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it.each(['unfinished', 'missing closing brace"'])('rejects a parallel call with %s', async (tail) => {
      const { result } = stream(prefix + fragment(1, tail) + end);
      await expect(result).rejects.toMatchObject({ retriable: false, message: expect.stringMatching(/tool|工具/i) });
    });

    it('never silently inserts replacement characters for broken UTF-8 bytes', async () => {
      const bytes = new TextEncoder().encode(prefix + fragment(1, '🌸') + suffix);
      bytes[bytes.indexOf(0xf0) + 1] = 0xff;
      const { result } = stream(bytes);
      await expect(result).rejects.toMatchObject({ retriable: false, message: expect.stringMatching(/UTF-8/) });
    });

    it('still accepts comments, heartbeats, gateway noise and valid Unicode', async () => {
      const { result } = stream('data: {not JSON}\n\n' + prefix + ': heartbeat\n\ndata: ping\n\n'
        + fragment(1, '🌸�') + suffix);
      expect((await result).choices[0]?.message.toolCalls).toEqual([
        { id: 'write-0', name: 'write', arguments: {} },
        { id: 'write-1', name: 'write', arguments: { relativePath: 'draft.txt', content: 'before🌸�after' } },
      ]);
    });

    it('combines split surrogate pairs before emitting text and before validating arguments', async () => {
      const { result, deltas } = stream(text('头\ud83e') + text('\udd8a尾') + prefix
        + fragment(1, '\ud83e') + fragment(1, '\udd8a') + suffix);
      const message = (await result).choices[0]?.message;
      expect(message?.toolCalls?.[1].arguments.content).toBe('before🦊after');
      expect(message?.content).toBe('头🦊尾');
      expect(deltas.join('')).toBe(message?.content);
      expect(deltas.every(delta => !/[\uD800-\uDFFF]/u.test(delta))).toBe(true);
    });

    it('rejects unpaired escapes in nested tool arguments while preserving literal code examples', async () => {
      const literal = { lines: ['\\ud800'] };
      const ok = stream(start(0) + fragment(0, JSON.stringify(literal)) + end);
      expect((await ok.result).choices[0]?.message.toolCalls?.[0].arguments).toEqual(literal);
      const bad = stream(start(0) + fragment(0, JSON.stringify({ lines: ['\ud800'] })) + end);
      await expect(bad.result).rejects.toMatchObject({ retriable: false });
    });

    it.each(['bad\ud800text', 'bad\udc00', 'dangling\ud800'])('rejects broken UTF-16 in text %#', async content => {
      const { result, deltas } = stream(text(content) + end);
      await expect(result).rejects.toMatchObject({ retriable: false, message: expect.stringMatching(/UTF-16/) });
      expect(deltas.every(delta => !/[\uD800-\uDFFF]/u.test(delta))).toBe(true);
    });
  });
}
