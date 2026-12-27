import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Logger, type LogRecord, type LogSink } from '@codepapr/common';
import { ClaudeProvider } from '../src/providers/ClaudeProvider';
import { DeepSeekProvider } from '../src/providers/DeepSeekProvider';
import { OpenAIProvider } from '../src/providers/OpenAIProvider';
import { ResponseProvider } from '../src/providers/ResponseProvider';

const records: LogRecord[] = [];
const sink: LogSink = { write: record => records.push(record) };
const level = Logger.getLevel();
const request = { model: 'fixture', messages: [] };
const config = {
  apiKey: 'ECHO_KEY_FIXTURE',
  extraHeaders: { 'x-gateway-secret': 'ECHO_HEADER_FIXTURE' },
  baseURL: 'https://gateway.example/v1?token=ECHO_URL_FIXTURE',
  maxRetries: 2,
  streamMaxRetries: 1,
  requestRetryDelayMs: () => 0,
  streamRetryDelayMs: () => 0,
};
const echo = `Invalid credential: Bearer ${config.apiKey} ${config.extraHeaders['x-gateway-secret']} ${config.baseURL}`;

beforeEach(() => {
  records.length = 0;
  Logger.setLevel('debug');
  Logger.addSink(sink);
});

afterEach(() => {
  Logger.removeSink(sink);
  Logger.setLevel(level);
});

function expectNoEcho() {
  const logs = JSON.stringify(records, (_key, value) =>
    value instanceof Error ? { ...value, message: value.message, stack: value.stack } : value);
  expect(logs).not.toContain('ECHO_');
}

function rejection(status: number, message = echo) {
  return new Response(JSON.stringify({ error: { message } }), {
    status, headers: { 'x-request-id': 'req-' + config.extraHeaders['x-gateway-secret'] },
  });
}

it('keeps useful 400 diagnostics without copying gateway credentials into the error', async () => {
  const provider = new OpenAIProvider({ ...config, fetchFn: async () => rejection(400) });
  const result = provider.chat(request);
  await expect(result).rejects.toMatchObject({
    status: 400, requestId: expect.stringMatching(/^req-/), responseBody: expect.stringContaining('Invalid credential'), attempts: 1,
  });
  await expect(result).rejects.toMatchObject({
    message: expect.not.stringContaining('ECHO_'),
    requestId: expect.not.stringContaining('ECHO_'),
    responseBody: expect.not.stringContaining('ECHO_'),
  });
  expect(records).toContainEqual(expect.objectContaining({
    data: expect.objectContaining({ status: 400, attempt: 1, retriable: false }),
  }));
  expectNoEcho();
});

it('excludes native transport errors and their URLs from retry logs', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new TypeError(echo));
  const onRequestRetry = vi.fn();
  const provider = new OpenAIProvider({ ...config, fetchFn, onRequestRetry });
  const result = provider.chat(request);
  await expect(result).rejects.toThrow('Invalid credential');
  await expect(result).rejects.not.toThrow('ECHO_');
  expect(onRequestRetry.mock.calls[0][2].message).not.toContain('ECHO_');
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(records.some(r => r.level === 'error')).toBe(true);
  expectNoEcho();
});

const providers = ([
  [OpenAIProvider, [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]],
  [DeepSeekProvider, [{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]],
  [ClaudeProvider, [
    { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
    { type: 'message_stop' },
  ]],
  [ResponseProvider, [
    { type: 'response.output_text.delta', delta: 'ok' },
    { type: 'response.completed', response: { status: 'completed' } },
  ]],
] as const).map(([Provider, frames]) => ({ name: Provider.name, Provider, frames }));

it.each(providers)('$name keeps connection and stream retries free of echoed credentials', async ({ Provider }) => {
  const fetchFn = vi.fn<typeof fetch>(async () => rejection(503));
  const onEvent = vi.fn();
  const provider = new Provider({ ...config, fetchFn });
  await expect(provider.streamChat(request, onEvent)).rejects.toMatchObject({ status: 503, attempts: 2 });
  expect(fetchFn).toHaveBeenCalledTimes(4);
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'request-retry' }));
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'stream-restart' }));
  expectNoEcho();
});

it.each(providers)('$name masks gateway credentials in embedded API and SSE errors', async ({ Provider }) => {
  const error = { error: { type: 'invalid_request_error', code: 'invalid_request_error', message: echo } };
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(error))
    .mockResolvedValueOnce(new Response('data: ' + JSON.stringify({ type: 'error', ...error }) + '\n\n'));
  const provider = new Provider({ ...config, fetchFn });
  for (const run of [() => provider.chat(request), () => provider.streamChat(request, vi.fn())]) {
    const result = run();
    await expect(result).rejects.toMatchObject({ message: expect.stringContaining('Invalid credential'), retriable: false });
    await expect(result).rejects.not.toThrow('ECHO_');
  }
  expectNoEcho();
});

it('masks credentials before truncation and preserves billing error classification', async () => {
  const message = 'x'.repeat(1960) + ' ' + config.apiKey + ' ' + config.extraHeaders['x-gateway-secret'];
  const fetchFn = vi.fn<typeof fetch>(async () => Response.json(
    { error: { message, code: 'insufficient_quota' } },
    { status: 429, headers: { 'x-request-id': 'req-short' } },
  ));
  const provider = new OpenAIProvider({ ...config, fetchFn });
  await expect(provider.chat(request)).rejects.toMatchObject({
    requestId: 'req-short', status: 429, retriable: false, responseBody: expect.not.stringContaining('ECHO_'),
  });
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it.each(providers)('$name skips malformed SSE without logging the line or parser error', async ({ Provider, frames }) => {
  const body = 'data: ' + echo + '\n\n'
    + frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n';
  const provider = new Provider({ ...config, fetchFn: async () => new Response(body) });
  const onEvent = vi.fn();
  await provider.streamChat(request, onEvent);
  expect(onEvent).toHaveBeenCalledWith({ type: 'content-delta', delta: 'ok' });
  expect(records.some(r => r.level === 'warn' && r.message.includes('SSE'))).toBe(true);
  expectNoEcho();
});

const thinkingProviders = [OpenAIProvider, DeepSeekProvider].map(Provider => ({ name: Provider.name, Provider }));

it.each(thinkingProviders)('$name omits raw reasoning fallback errors', async ({ Provider }) => {
  const fetchFn = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(rejection(400, 'reasoning_content must be passed back ' + echo))
    .mockResolvedValueOnce(rejection(400));
  const provider = new Provider({ ...config, fetchFn });
  await expect(provider.chat({ ...request, thinking: { type: 'enabled' } })).rejects.toMatchObject({ status: 400 });
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expectNoEcho();
});
