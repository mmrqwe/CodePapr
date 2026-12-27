import { describe, expect, it, vi } from 'vitest';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const request = { model: 'test', messages: [] };
function stream(...events: unknown[]) {
  return new ResponseProvider({
    apiKey: 'test', streamMaxRetries: 0,
    fetchFn: async () => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('')),
  });
}

describe('Responses native and compatible outputs', () => {
  it('keeps interleaved tool fragments with their indexes when only the first delta has IDs', async () => {
    const provider = stream(
      { choices: [{ delta: { tool_calls: [
        { index: 0, id: 'a', function: { name: 'read', arguments: '{"path":' } },
        { index: 1, id: 'b', function: { name: 'grep', arguments: '{"query":' } },
      ] } }] },
      { choices: [{ delta: { tool_calls: [
        { index: 1, function: { arguments: '"needle"}' } },
        { index: 0, function: { arguments: '"README.md"}' } },
      ] }, finish_reason: 'tool_calls' }] },
    );
    const response = await provider.streamChat(request, vi.fn());
    expect(response.choices[0].message.toolCalls).toEqual([
      { id: 'a', name: 'read', arguments: { path: 'README.md' } },
      { id: 'b', name: 'grep', arguments: { query: 'needle' } },
    ]);
  });

  it('uses complete tool arguments and text from done events without duplicating deltas', async () => {
    const provider = stream(
      { type: 'response.output_item.added', item: { id: 'fc_a', type: 'function_call', call_id: 'a', name: 'write' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_a', delta: '{"content":' },
      { type: 'response.function_call_arguments.done', item_id: 'fc_a', arguments: '{"content":"hi"}' },
      { type: 'response.output_text.delta', delta: 'Read' },
      { type: 'response.output_text.done', text: 'Ready' },
      { type: 'response.completed', response: { status: 'completed' } },
    );
    const onEvent = vi.fn();
    const response = await provider.streamChat(request, onEvent);
    expect(response.choices[0].message.toolCalls).toEqual([{ id: 'a', name: 'write', arguments: { content: 'hi' } }]);
    expect(response.choices[0].message.content).toBe('Ready');
    expect(onEvent.mock.calls.map(([event]) => event.delta).join('')).toBe('Ready');
  });

  it('keeps all message and reasoning items from the final output, including identical text', async () => {
    const provider = stream(
      { type: 'response.output_text.delta', delta: 'one' },
      { type: 'response.completed', response: {
        status: 'completed',
        output: [
          { type: 'reasoning', summary: 'A' }, { type: 'message', content: 'one' },
          { type: 'reasoning', summary: 'B' }, { type: 'message', content: 'two' }, { type: 'message', content: 'two' },
        ],
      } },
    );
    const result = await provider.streamChat(request, vi.fn());
    expect(result.choices[0].message).toMatchObject({ content: 'onetwotwo', reasoningContent: 'AB' });
  });

  it.each(['length', undefined])('drops truncated non-streaming tool calls with finish_reason=%s', async finish_reason => {
    const provider = new ResponseProvider({
      apiKey: 'test', requestBodyOverrides: { max_output_tokens: 64 },
      fetchFn: async () => Response.json({
        choices: [{ finish_reason, message: { content: 'partial', tool_calls: [
          { id: 'a', function: { name: 'write', arguments: '{"content":"half"' } },
        ] } }],
        usage: { completion_tokens: finish_reason ? 32 : 64 },
      }),
    });
    const response = await provider.chat(request);
    expect(response.choices[0]).toMatchObject({
      finishReason: 'length', message: { content: 'partial' }, outputTruncation: { maxOutputTokens: 64 },
    });
    expect(response.choices[0].message.toolCalls).toBeUndefined();
  });
});
