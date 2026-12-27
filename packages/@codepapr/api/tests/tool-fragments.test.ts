import { describe, expect, it, vi } from 'vitest';
import { ClaudeProvider, DeepSeekProvider, OpenAIProvider, ResponseProvider } from '../src';

const request = { model: 'fixture', messages: [] };
const stream = (...frames: unknown[]) => new Response(frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join(''));
const call = (index: number, id: string, args: string, name?: string) => ({ index, id, function: { name, arguments: args } });
const tools = (calls: unknown[], done = false) => ({ choices: [{
  delta: { tool_calls: calls }, finish_reason: done ? 'tool_calls' : null,
}] });
const expected = [
  { id: 'a', name: 'read', arguments: { path: '甲 one.md' } },
  { id: 'b', name: 'read', arguments: { path: 'b.md' } },
];
const providers = [OpenAIProvider, DeepSeekProvider, ResponseProvider].map(Provider => ({ Provider }));

describe.each(providers)('$Provider.name compatible fragments', ({ Provider }) => {
  it('retains the original ID when a gateway sends empty IDs on later fragments', async () => {
    const fetchFn = async () => stream(
      tools([call(0, 'a', '{"path":"甲', 'read'), call(1, 'b', '{"path":"', 'read')]),
      tools([call(1, '', 'b.md"}'), call(0, ' ', ' one.md"}')], true),
    );
    const provider = new Provider({ apiKey: 'fixture', fetchFn });
    expect((await provider.streamChat(request, vi.fn())).choices[0].message.toolCalls).toEqual(expected);
  });

  it('accepts the first real ID on a later fragment, preserving any anonymous index', async () => {
    const fetchFn = async () => stream(
      tools([call(0, '', '{"path":"甲', 'read'), call(3, '', '{}', 'check')]),
      tools([call(0, 'a', ' one.md"}')], true),
    );
    const provider = new Provider({ apiKey: 'fixture', fetchFn });
    expect((await provider.streamChat(request, vi.fn())).choices[0].message.toolCalls).toEqual([
      expected[0], { id: 'tool-call-3', name: 'check', arguments: {} },
    ]);
  });

  it('rejects a conflicting ID in a shared index instead of joining unrelated argument fragments', async () => {
    const fetchFn = vi.fn(async () => stream(
      tools([call(0, 'a', '{"path":"甲', 'read'), call(1, 'b', '{}', 'check')]),
      tools([call(0, 'other', ' one.md"}')], true),
    ));
    const provider = new Provider({ apiKey: 'fixture', fetchFn, streamRetryDelayMs: () => 0 });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ retriable: false, provider: provider.name });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

const item = (output_index: number, call_id: string, id: string, args = '') => ({
  type: 'response.output_item.added', output_index, item: { type: 'function_call', id, call_id, name: 'read', arguments: args },
});
const delta = (output_index: number, text: string, item_id?: string) => ({
  type: 'response.function_call_arguments.delta', output_index, item_id, delta: text,
});
const done = { type: 'response.completed', response: { status: 'completed' } };

describe('Responses output identities', () => {
  it('keeps interleaved output_index-only fragments in output order with skipped reasoning slots', async () => {
    const provider = new ResponseProvider({ apiKey: 'fixture', fetchFn: async () => stream(
      item(3, 'b', 'item-b'), item(1, 'a', 'item-a'),
      delta(1, '{"path":"甲'), delta(3, '{"path":"b'), delta(3, '.md"}'), delta(1, ' one.md"}'), done,
    ) });
    expect((await provider.streamChat(request, vi.fn())).choices[0].message.toolCalls).toEqual(expected);
  });

  it('identifies early delta and done fragments by index without appending to the last item', async () => {
    const provider = new ResponseProvider({ apiKey: 'fixture', fetchFn: async () => stream(
      delta(0, '{"path":"甲'), item(0, 'a', 'item-a'), item(1, 'b', 'item-b'),
      { type: 'response.function_call_arguments.done', output_index: 0, arguments: '{"path":"甲 one.md"}' },
      delta(1, '{"path":"b.md"}'), done,
    ) });
    expect((await provider.streamChat(request, vi.fn())).choices[0].message.toolCalls).toEqual(expected);
  });

  it('rejects an output index that conflicts with the item ID', async () => {
    const fetchFn = vi.fn(async () => stream(
      item(0, 'a', 'item-a'), item(1, 'b', 'item-b'), delta(0, '{"path":"a"}', 'item-b'), done,
    ));
    const provider = new ResponseProvider({ apiKey: 'fixture', fetchFn, streamRetryDelayMs: () => 0 });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ retriable: false });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it.each([true, false])('preserves both output items for Agent duplicate-ID validation (stream=%s)', async useStream => {
    const items = [item(0, 'a', 'item-a', '{"path":"甲 one.md"}'), item(1, 'a', 'item-b', '{"path":"b.md"}')];
    const response = { status: 'completed', output: items.map(f => f.item) };
    const fetchFn = async () => useStream
      ? stream(...items, { type: 'response.completed', response }) : Response.json(response);
    const provider = new ResponseProvider({ apiKey: 'fixture', fetchFn });
    const result = useStream ? await provider.streamChat(request, vi.fn()) : await provider.chat(request);
    expect(result.choices[0].message.toolCalls).toEqual([expected[0], { ...expected[1], id: 'a' }]);
  });
});

describe('Claude tool indexes', () => {
  const block = (id: string, index?: number) => ({
    type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'read', input: {} },
  });
  const input = (path: string, index?: number) => ({
    type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ path }) },
  });
  it('preserves each consecutive block when the gateway omits indexes', async () => {
    const provider = new ClaudeProvider({ apiKey: 'fixture', fetchFn: async () => stream(
      block('a'), input('甲 one.md'), { type: 'content_block_stop' },
      block('b'), input('b.md'), { type: 'content_block_stop' }, { type: 'message_stop' },
    ) });
    expect((await provider.streamChat(request, vi.fn())).choices[0].message.toolCalls).toEqual(expected);
  });
  it('rejects a reused explicit index instead of silently replacing the earlier call', async () => {
    const fetchFn = vi.fn(async () => stream(
      block('a', 1), input('甲 one.md', 1), block('b', 1), input('b.md', 1), { type: 'message_stop' },
    ));
    const provider = new ClaudeProvider({ apiKey: 'fixture', fetchFn, streamRetryDelayMs: () => 0 });
    await expect(provider.streamChat(request, vi.fn())).rejects.toMatchObject({ retriable: false });
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});
