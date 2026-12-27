import { describe, expect, it, vi } from 'vitest';
import { ClaudeProvider } from '../src/providers/ClaudeProvider';
import { DeepSeekProvider } from '../src/providers/DeepSeekProvider';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const request = { model: 'fixture', messages: [] };
const text = 'Cannot complete that request.';
const write = { id: 'write', index: 0, type: 'function', function: {
  name: 'write', arguments: '{"path":"draft.txt","content":"new"}',
} };
const claudeTool = { id: write.id, type: 'tool_use', name: 'write', input: JSON.parse(write.function.arguments) };
const responseTool = {
  type: 'function_call', call_id: write.id, name: 'write', arguments: write.function.arguments,
};
const refusal = { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: text }] };
type Provider = typeof OpenAIProvider | typeof DeepSeekProvider | typeof ClaudeProvider | typeof ResponseProvider;

function run(Provider: Provider, payload: unknown, stream: boolean) {
  const body = stream
    ? (payload as unknown[]).map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n'
    : JSON.stringify({ id: 'fixture', usage: {}, ...(payload as object) });
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(body, {
    headers: { 'Content-Type': stream ? 'text/event-stream' : 'application/json' },
  }));
  const provider = new Provider({ apiKey: 'fixture', fetchFn, streamRetryDelayMs: () => 0 });
  const deltas: string[] = [];
  const response = stream
    ? provider.streamChat(request, event => { if (event.type === 'content-delta') deltas.push(event.delta); })
    : provider.chat(request);
  return { response, fetchFn, deltas };
}

describe.each([false, true])('explicit terminal outcomes (stream=%s)', stream => {
  for (const Provider of [OpenAIProvider, DeepSeekProvider, ResponseProvider]) {
    const chat = (message: object, finish_reason = 'stop') => {
      const frame = { choices: [{ [stream ? 'delta' : 'message']: message, finish_reason }] };
      return run(Provider, stream ? [frame] : frame, stream);
    };
    it.each(['content_filter', 'error', 'cancelled', 'refusal', 'insufficient_system_resource'])(
      Provider.name + ' rejects a tool batch ending in %s', async reason => {
        const { response, fetchFn } = chat({ tool_calls: [write] }, reason);
        await expect(response).rejects.toMatchObject({ retriable: false });
        expect(fetchFn).toHaveBeenCalledOnce();
      },
    );
    it(Provider.name + ' keeps the refusal message and suppresses conflicting calls', async () => {
      const { response, deltas } = chat({ refusal: text, content: null });
      expect((await response).choices[0].message.content).toBe(text);
      if (stream) expect(deltas).toEqual([text]);
      await expect(chat({ refusal: text, tool_calls: [write] }).response).rejects.toMatchObject({ retriable: false });
      await expect(chat({ content: null }, 'content_filter').response).rejects.toMatchObject({ retriable: false });
    });
  }

  it('Claude preserves refusal text and never submits an accompanying tool', async () => {
    const claude = (tool: boolean, stop_reason: string) => run(ClaudeProvider, stream ? [
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      ...(tool ? [{ type: 'content_block_start', index: 1, content_block: claudeTool }] : []),
      { type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' },
    ] : { content: [{ type: 'text', text }, ...(tool ? [claudeTool] : [])], stop_reason }, stream).response;
    expect((await claude(false, 'refusal')).choices[0].message.content).toBe(text);
    await expect(claude(true, 'refusal')).rejects.toMatchObject({ retriable: false });
    expect((await claude(true, 'max_tokens')).choices[0].message.toolCalls).toBeUndefined();
  });

  it('Responses refuses mixed refusal / tool output even for a completed request', async () => {
    const invoke = (output: object[]) => {
      const response = { status: 'completed', output };
      return run(ResponseProvider, stream ? [{ type: 'response.completed', response }] : response, stream).response;
    };
    expect((await invoke([refusal])).choices[0].message.content).toBe(text);
    await expect(invoke([responseTool, refusal])).rejects.toMatchObject({ retriable: false });
    await expect(invoke([{ ...responseTool, status: 'incomplete' }])).rejects.toMatchObject({ retriable: false });
  });
});

it.each(['failed', 'incomplete', 'cancelled'])('Responses retains an explicit %s frame over a conflicting final status', async status => {
  const { response, fetchFn } = run(ResponseProvider, [
    { type: 'response.output_item.added', item: responseTool },
    { type: 'response.' + status, response: { status: 'completed', incomplete_details: { reason: 'content_filter' } } },
  ], true);
  await expect(response).rejects.toMatchObject({ retriable: false });
  expect(fetchFn).toHaveBeenCalledOnce();
});

it('does not revive a truncated Responses tool on a later completed frame', async () => {
  const { response } = run(ResponseProvider, [
    { type: 'response.output_item.added', item: responseTool },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    { type: 'response.completed', response: { status: 'completed' } },
  ], true);
  const choice = (await response).choices[0];
  expect(choice.finishReason).toBe('length');
  expect(choice.message.toolCalls).toBeUndefined();
});

it.each([OpenAIProvider, DeepSeekProvider, ResponseProvider])('ignores a later success marker after an explicit tool failure', async Provider => {
  const { response } = run(Provider, [
    { choices: [{ delta: { tool_calls: [write] }, finish_reason: 'error' }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
  ], true);
  await expect(response).rejects.toMatchObject({ retriable: false });
});
