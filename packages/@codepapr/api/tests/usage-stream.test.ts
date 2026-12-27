import { expect, it, vi } from 'vitest';
import { DeepSeekProvider } from '../src/providers/DeepSeekProvider';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

function stream(frames: unknown[]) {
  return vi.fn<typeof fetch>(async () => new Response(
    frames.map(f => 'data: ' + JSON.stringify(f) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ));
}

const request = { model: 'fixture', messages: [] };

it.each([
  { name: 'official hit and miss', fields: { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 }, read: 40 },
  { name: 'hit alone', fields: { prompt_cache_hit_tokens: 40 }, read: 40 },
  { name: 'miss alone', fields: { prompt_cache_miss_tokens: 60 }, read: 40 },
  { name: 'zero misses', fields: { prompt_cache_miss_tokens: 0 }, read: 100 },
  { name: 'zero hits', fields: { prompt_cache_hit_tokens: 0, cache_hit_tokens: 40 }, read: 0 },
  { name: 'native misses plus legacy zero', fields: { prompt_cache_miss_tokens: 60, cache_hit_tokens: 0 }, read: 40 },
  { name: 'native zero misses plus legacy hits', fields: { prompt_cache_miss_tokens: 0, cache_hit_tokens: 40 }, read: 100 },
  { name: 'legacy hit after malformed counters', fields: { prompt_cache_hit_tokens: 'x', cache_hit_tokens: 40 }, read: 40 },
  { name: 'impossible miss', fields: { prompt_cache_miss_tokens: 101 }, read: 0 },
  { name: 'nested chat details', fields: { prompt_tokens_details: { cached_tokens: 40 } }, read: 40 },
])('keeps disjoint buckets on a relay with $name', async ({ fields, read }) => {
  for (const Provider of [OpenAIProvider, DeepSeekProvider]) {
    const fetchFn = stream([
      { choices: [{ delta: { content: 'answer' } }], usage: { prompt_tokens: 100 } },
      { choices: [], usage: fields },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { completion_tokens: 7 } },
    ]);
    const result = await new Provider({ apiKey: 'fixture', fetchFn }).streamChat(request, vi.fn());
    expect(result.usage, Provider.name).toMatchObject({
      input_tokens: 100 - read, cache_read_input_tokens: read, cache_creation_input_tokens: 0, output_tokens: 7,
    });
  }
});

it.each([OpenAIProvider, DeepSeekProvider])('honors native zeroes before conflicting relay fields in %s', async Provider => {
  const usage = Provider === DeepSeekProvider
    ? { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100, prompt_tokens_details: { cached_tokens: 60 } }
    : { prompt_cache_hit_tokens: 60, prompt_cache_miss_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } };
  const fetchFn = stream([{ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }], usage: {
    ...usage, prompt_tokens: 100, completion_tokens: 7,
  } }]);
  const result = await new Provider({ apiKey: 'fixture', fetchFn }).streamChat(request, vi.fn());
  expect(result.usage).toMatchObject({ input_tokens: 100, cache_read_input_tokens: 0 });
});

it('keeps both explicit relay buckets when a non-streaming chat omits the prompt total', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => Response.json({
    id: 'relay', choices: [{ message: { role: 'assistant', content: 'answer' }, finish_reason: 'stop' }],
    usage: { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60, completion_tokens: 7 },
  }));
  const result = await new OpenAIProvider({ apiKey: 'fixture', fetchFn }).chat(request);
  expect(result.usage).toMatchObject({ input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 7 });
});

it.each([
  { prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 },
  { prompt_tokens_details: { cached_tokens: 40 } },
])('does not subtract a cache bucket twice when both total and net input are present (%j)', async fields => {
  const fetchFn = stream([{ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }], usage: {
    ...fields, prompt_tokens: 100, input_tokens: 60, completion_tokens: 7,
  } }]);
  const result = await new OpenAIProvider({ apiKey: 'fixture', fetchFn }).streamChat(request, vi.fn());
  expect(result.usage).toMatchObject({ input_tokens: 60, cache_read_input_tokens: 40, output_tokens: 7 });
});

it.each([
  { input_tokens: 60, prompt_cache_hit_tokens: 40, prompt_cache_miss_tokens: 60 },
  { input_tokens: 60, prompt_cache_hit_tokens: 40, total_tokens: 107 },
  { input_tokens: 60, prompt_cache_miss_tokens: 60, total_tokens: 107 },
  { input_tokens: 100, prompt_tokens: 100, cache_read_input_tokens: 40, total_tokens: 107 },
  { input_tokens: 60, cache_read_input_tokens: 40, total_tokens: 107 },
  { input_tokens: 60, cache_read_input_tokens: 40 },
])('cross-checks relay aliases with known cache or total counts (%j)', async fields => {
  const fetchFn = stream([
    { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }], usage: fields },
    { choices: [], usage: { completion_tokens: 7 } },
  ]);
  const result = await new OpenAIProvider({ apiKey: 'fixture', fetchFn }).streamChat(request, vi.fn());
  expect(result.usage).toEqual({
    input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 7,
  });
});

it.each(['openai', 'deepseek'])('%s keeps early input usage when later frames only report output', async kind => {
  const deepseek = kind === 'deepseek';
  const Provider = deepseek ? DeepSeekProvider : OpenAIProvider;
  const fetchFn = stream([
    { choices: [{ delta: { content: 'answer' } }], usage: {
      prompt_tokens: 100, completion_tokens: 3,
      ...(deepseek ? { prompt_cache_hit_tokens: 60 } : { prompt_tokens_details: { cached_tokens: 60 } }),
    } },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: null, completion_tokens: 15 } },
    { choices: [], usage: {} },
  ]);
  const provider = new Provider({ apiKey: 'fixture', fetchFn });
  const result = await provider.streamChat(request, vi.fn());
  expect(result.usage).toMatchObject({ input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 15 });
});

it('keeps earlier Responses cache details on a partial update and honors explicit zeroes', async () => {
  const fetchFn = stream([
    { type: 'response.created', response: { id: 'test', usage: {
      input_tokens: 100, output_tokens: 2, input_tokens_details: { cached_tokens: 60, cache_write_tokens: 20 },
    } } },
    { type: 'response.output_text.delta', delta: 'answer' },
    { type: 'response.completed', response: { status: 'completed', usage: {
      output_tokens: 13, input_tokens_details: { cache_write_tokens: 0 },
    } } },
  ]);
  const provider = new ResponseProvider({ apiKey: 'fixture', fetchFn });
  const result = await provider.streamChat(request, vi.fn());
  expect(result.usage).toEqual({
    input_tokens: 40, cache_read_input_tokens: 60, cache_creation_input_tokens: 0, output_tokens: 13,
  });
});

it('takes the last valid value per cache-write duration instead of adding repeated counters', async () => {
  const details = (ttl: object) => ({ prompt_tokens_details: { cache_write_tokens_details: ttl } });
  const fetchFn = stream([
    { choices: [{ delta: { content: 'answer' } }], usage: {
      prompt_tokens: 100, ...details({ ttl_30m_tokens: 10, ttl_12h_tokens: 12 }),
    } },
    { choices: [], usage: { ...details({ ttl_30m_tokens: 18 }), completion_tokens: 9 } },
    { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: -1 } },
  ]);
  const result = await new OpenAIProvider({ apiKey: 'fixture', fetchFn }).streamChat(request, vi.fn());
  expect(result.usage).toMatchObject({ input_tokens: 50, cache_creation_input_tokens: 30, output_tokens: 9 });
});
