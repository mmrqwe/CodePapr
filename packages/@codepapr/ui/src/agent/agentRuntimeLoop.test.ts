import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../store/internals/defaults';
import { toWorkerAgentSettings } from '../store/internals/workerSettings';
import type { AgentWorkerToMainMessage, AppAgentPayload, MainToAgentWorkerMessage } from './agentWorkerProtocol';

function stream(delta: unknown, finishReason: 'tool_calls' | 'stop'): Response {
  const chunk = {
    id: 'test-completion',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function readTool() {
  return stream({ tool_calls: [{
    index: 0, id: 'tool-read', type: 'function', function: { name: 'read', arguments: '{}' },
  }] }, 'tool_calls');
}

function chatPayload() {
  const settings = toWorkerAgentSettings({
    ...DEFAULT_SETTINGS, apiMode: 'custom', apiFormat: 'openai', apiKey: 'fixture',
    baseURL: 'https://test.invalid', model: 'fixture', streamIdleTimeoutMs: 10_000,
  });
  return {
    requestId: 'stream', sessionId: 'chat', workspacePath: '/fixture', messages: [],
    model: settings.model, providerName: 'openai' as const, settings, systemPrompt: 'test',
    userInput: 'hello', runtime: {},
    toolDefinitions: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
    parameters: { temperature: 0, topP: 1, maxTokens: 20, thinkingEnabled: false, reasoningEffort: '' as const },
  };
}

describe('agent runtime tool IPC', () => {
  afterEach(() => vi.useRealTimers());

  it.each(['connection', 'body', 'cancel'])('bounds a provider that ignores abort during %s and keeps the next turn usable', async kind => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const messages: AgentWorkerToMainMessage[] = [];
    const body = new ReadableStream<Uint8Array>();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => {
        if (kind === 'body') return new Response(body, { status: 502 });
        return new Promise<Response>(() => {});
      })
      .mockResolvedValueOnce(stream({ content: 'done' }, 'stop'));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload: chatPayload() });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    if (kind === 'cancel') deliver({ type: 'cancel-session', requestId: 'stream' });
    await vi.advanceTimersByTimeAsync(71_000);
    // The API now bounds transports that ignore abort, before the fallback
    // watchdog. A stuck first connection must not overlap a replay.
    expect(fetch).toHaveBeenCalledOnce();
    const terminal = messages.filter(m => m.type === 'error' || m.type === 'result' || m.type === 'cancelled');
    expect(terminal).toEqual([expect.objectContaining(kind === 'cancel'
      ? { type: 'cancelled', requestId: 'stream' }
      : { type: 'error', requestId: 'stream', errorName: 'ProviderRequestError',
        error: expect.stringContaining('timed out'),
        errorDetails: expect.objectContaining({ attempts: 1, retriable: false }) })]);
    deliver({ type: 'chat', payload: { ...chatPayload(), requestId: 'next' } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'result' && m.requestId === 'next')).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(['headers', 'heartbeat'])('does not interrupt a slow chat after a concurrent one ends (%s)', async stage => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const messages: AgentWorkerToMainMessage[] = [];
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { source = controller; } });
    let answer!: (response: Response) => void;
    const first = new Promise<Response>(resolve => { answer = resolve; });
    if (stage === 'heartbeat') answer(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(stream({ content: 'second' }, 'stop'))
      .mockResolvedValueOnce(stream({ content: 'first' }, 'stop'));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload: chatPayload() });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    deliver({ type: 'chat', payload: { ...chatPayload(), requestId: 'quick', sessionId: 'second' } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'result' && m.requestId === 'quick')).toBe(true));
    for (let index = 0; index < 3; index++) {
      if (stage === 'heartbeat') source.enqueue(new TextEncoder().encode(': keepalive\n\n'));
      await vi.advanceTimersByTimeAsync(4_000);
    }
    expect(messages.filter(m => m.type === 'error')).toEqual([]);
    if (stage === 'headers') {
      answer(stream({ content: 'first' }, 'stop'));
      source.close();
    } else {
      // Empty heartbeats cannot postpone the provider's own idle reconnect.
      expect(messages.some(m => m.type === 'stream' && m.event.type === 'stream-restart')).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    await vi.waitFor(() => expect(messages.filter(m => m.type === 'result').map(m => m.requestId)).toEqual(['quick', 'stream']));
    expect(fetch).toHaveBeenCalledTimes(stage === 'headers' ? 2 : 3);
  });

  it.each(['empty', 'broken', 'http', 'rate-limit'])('honors provider and round backoff even past a short idle setting (%s)', async kind => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const messages: AgentWorkerToMainMessage[] = [];
    const failures = kind === 'rate-limit' ? 1 : kind === 'http' ? 5 : 3;
    let attempts = 0;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (++attempts > failures) return stream({ content: 'done' }, 'stop');
      if (kind === 'empty') return stream({ content: '' }, 'stop');
      if (kind === 'http') return new Response('not ready', { status: 503 });
      if (kind === 'rate-limit') return new Response('busy', { status: 429, headers: { 'Retry-After': '25' } });
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('fixture')); } }),
        { headers: { 'content-type': 'text/event-stream' } });
    });
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload: chatPayload() });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    if (kind === 'rate-limit') {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(fetch).toHaveBeenCalledOnce();
      expect(messages.filter(m => m.type === 'error')).toEqual([]);
    }
    await vi.advanceTimersByTimeAsync(32_000);
    expect(messages.filter(m => m.type === 'error')).toEqual([]);
    expect(messages.filter(m => m.type === 'result')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(failures + 1);
  });

  it('forwards mixed App reasoning and text deltas in the order sent by the provider', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const chunks = [{ reasoning_content: 'first' }, { content: 'A' }, { reasoning_content: 'next' }, { content: 'B' }];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(chunks.map((delta, index) =>
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: index === 3 ? 'stop' : null }] }) + '\n\n'
    ).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'init', payload: chatPayload() });
    deliver({ type: 'run-app-agent', requestId: 'mixed', payload: { appId: 'app', agentName: 'reader', task: 'test' } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'app-agent-result')).toBe(true));
    const events = messages.flatMap(m => m.type === 'app-agent-stream' && 'delta' in m.event ? [m.event.delta] : []);
    expect(events).toEqual(['first', 'A', 'next', 'B']);
  });

  it.each([undefined, 'snapshot', 'off'] as const)('preserves model input across context diagnostics (%s)', async requestContext => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'ok' }, 'stop'));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    const history = 'prior conversation'.repeat(250);
    deliver({ type: 'chat', payload: {
      ...chatPayload(),
      requestContext,
      messages: [{ id: 'u1', role: 'user', content: history, timestamp: 1 }],
    } });
    await vi.waitFor(() => expect(messages.some(message => message.type === 'result')).toBe(true));
    expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain(history);
    const contexts = messages.flatMap(message =>
      message.type === 'stream' && message.event.type === 'request-context' ? [message.event] : []);
    expect(contexts).toHaveLength(requestContext === 'off' ? 0 : 1);
    if (requestContext !== 'off') {
      if (requestContext === 'snapshot') expect(contexts[0].content.length).toBe(0);
      else expect(contexts[0].content).toContain(history);
      expect(contexts[0].snapshot.messages.some(row => row.content === history)).toBe(true);
      expect(contexts[0].snapshot.tokensByStage.conversation).toBeGreaterThan(0);
    }
  });

  it.each(['cancel', 'mismatched reply'])('keeps a concurrent App tool independent of a chat with the same ID prefix (%s)', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(readTool())
      .mockResolvedValueOnce(readTool())
      .mockResolvedValueOnce(stream({ content: 'done' }, 'stop'));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload: chatPayload() });
    const tools = () => messages.filter(message => message.type === 'tool-request');
    await vi.waitFor(() => expect(tools()).toHaveLength(1));
    const app = reason === 'cancel' ? 'stream:app' : 'separate-app';
    deliver({ type: 'run-app-agent', requestId: app,
      payload: { appId: 'app', agentName: 'reader', task: 'check file', local: 'read' } });
    await vi.waitFor(() => expect(tools()).toHaveLength(2));
    const id = tools()[1].toolRequestId;
    deliver({ type: 'cancel-session', requestId: 'stream' });
    if (reason === 'mismatched reply') {
      deliver({ type: 'tool-response', payload: { requestId: 'stream', toolRequestId: id, success: true, result: 'wrong' } });
    }
    deliver({ type: 'tool-response', payload: { requestId: app, toolRequestId: id, success: true, result: 'app-data' } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'app-agent-result')).toBe(true));
    const input = JSON.parse(String(fetch.mock.calls[2][1]?.body)).messages;
    expect(input.find((row: { role: string }) => row.role === 'tool').content).toContain('app-data');
    expect(messages.some(m => m.type === 'app-agent-stream' && m.event.type === 'request-context' && m.event.content)).toBe(true);
  });

  it('sends provider status and attempt counts without gateway credentials', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const payload = chatPayload();
    payload.settings.apiKey = 'API_ECHO_FIXTURE';
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(
      { error: { message: 'Gateway rejected ' + payload.settings.apiKey } },
      { status: 400, headers: { 'x-request-id': 'req-23' } },
    ));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload });
    await vi.waitFor(() => expect(messages.some(message => message.type === 'error')).toBe(true));
    const failure = messages.find(message => message.type === 'error');
    expect(failure).toMatchObject({
      errorName: 'ProviderRequestError', error: expect.stringContaining('Gateway rejected'),
      errorDetails: { status: 400, requestId: 'req-23', attempts: 1, maxRetries: 6, retriable: false },
    });
    expect(JSON.stringify(failure)).not.toContain(payload.settings.apiKey);
  });

  it.each(['interrupt', 'stop', 'tool-stop'])('settles exactly once after a chat %s', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const controller = new AbortController();
    const body = new ReadableStream({
      start(stream) {
        controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason));
      },
    });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(reason === 'tool-stop' ? readTool() : new Response(body))
      .mockResolvedValueOnce(stream({ content: 'recovered' }, 'stop'));
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'chat', payload: chatPayload() });
    if (reason === 'tool-stop') {
      await vi.waitFor(() => expect(messages.some(m => m.type === 'tool-request')).toBe(true));
    } else {
      await vi.waitFor(() => expect(body.locked).toBe(true));
    }
    if (reason === 'interrupt') controller.abort();
    else deliver({ type: 'cancel-session', requestId: 'stream' });
    await vi.advanceTimersByTimeAsync(6_000);
    const terminal = messages.map(m => m.type).filter(type => ['error', 'result', 'cancelled'].includes(type));
    expect(terminal).toEqual(reason === 'interrupt' ? ['result'] : ['cancelled']);
    expect(fetch).toHaveBeenCalledTimes(reason === 'interrupt' ? 2 : 1);
    expect(body.locked).toBe(false);
  });

  it.each(['success', 'failure'])('preserves child %s when the completion notification throws', async outcome => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream({ tool_calls: [{
        index: 0, id: 'task', type: 'function',
        function: { name: 'task', arguments: JSON.stringify({ agent: 'reader', prompt: 'check' }) },
      }] }, 'tool_calls'))
      .mockResolvedValueOnce(outcome === 'success'
        ? stream({ content: 'reading complete' }, 'stop')
        : new Response('model rejected child', { status: 400 }))
      .mockResolvedValueOnce(stream({ content: 'finished' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({
      fetch, subscribe: fn => { deliver = fn; },
      postMessage: message => {
        messages.push(message);
        if (message.type === 'subagent-progress' && message.action === 'complete') throw new Error('delivery error');
      },
    });
    const payload = chatPayload();
    deliver({ type: 'chat', payload: {
      ...payload, settings: { ...payload.settings, agentToolProfile: 'default' },
      runtime: { agentDefinitions: [{ name: 'reader', description: 'Read', mode: 'subagent', prompt: 'Read.' }] },
    } });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'result')).toBe(true));
    const progress = messages.filter(m => m.type === 'subagent-progress');
    expect(progress.map(m => m.action)).toEqual(['start', 'complete']);
    expect(progress[1].runId).toBe(progress[0].runId);
    const results = messages.flatMap(m => m.type === 'stream' && m.event.type === 'tool-call-end' ? [m.event] : []);
    expect(results).toEqual([expect.objectContaining({ toolName: 'task', success: outcome === 'success' })]);
    if (outcome === 'success') expect(results[0].output).toContain('reading complete');
    else expect(results[0].error).toBeTruthy();
    expect(messages.filter(m => m.type === 'worker-diagnostic'))
      .toEqual([expect.objectContaining({ message: 'Failed to deliver subagent completion' })]);
    expect(JSON.stringify(messages)).not.toContain('delivery error');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('does not launch waiting subagents after cancelling a parallel batch', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const tools = Array.from({ length: 6 }, (_, index) => ({
      index, id: 'task-' + index, type: 'function',
      function: { name: 'task', arguments: JSON.stringify({ agent: 'reader', prompt: 'check ' + index }) },
    }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream({ tool_calls: tools }, 'tool_calls'))
      .mockImplementation((_, options) => new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
      }));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    const payload = chatPayload();
    deliver({ type: 'chat', payload: {
      ...payload, settings: { ...payload.settings, agentToolProfile: 'default' },
      runtime: { agentDefinitions: [{ name: 'reader', description: 'Read', mode: 'subagent', prompt: 'Read.' }] },
    } });
    const progress = (action: string) => messages.filter(m => m.type === 'subagent-progress' && m.action === action);
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(5));
    } finally {
      deliver({ type: 'cancel-session', requestId: payload.requestId });
    }
    await vi.waitFor(() => expect(progress('complete').length).toBeGreaterThanOrEqual(4));
    expect(progress('start')).toHaveLength(4);
    expect(progress('complete')).toHaveLength(4);
    expect(messages.filter(m => m.type === 'cancelled')).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each(['abort', 'request', 'reader', 'post'])('releases a proxied fetch without waiting for an end frame on %s', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const { getGlobalFetchFn } = await import('@codepapr/api');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({
      subscribe: fn => { deliver = fn; },
      postMessage: message => {
        messages.push(message);
        if (message.type !== 'fetch-request') return;
        if (reason === 'post') throw new Error('transport disconnected');
        deliver({ type: 'fetch-response-start', fetchId: message.fetchId, status: 200, statusText: 'OK', headers: [] });
      },
    });
    const controller = new AbortController();
    const signal = controller.signal;
    const url = 'https://test.invalid';
    const proxy = getGlobalFetchFn();
    const reply = reason === 'request' ? proxy(new Request(url, { signal })) : proxy(url, { signal });
    const cancels = () => messages.filter(message => message.type === 'fetch-cancel');
    if (reason === 'post') {
      await expect(reply).rejects.toThrow('transport disconnected');
      controller.abort();
      expect(cancels()).toHaveLength(0);
      return;
    }
    const reader = (await reply).body!.getReader();
    const settled = vi.fn();
    const read = reader.read().then(settled, settled);
    if (reason === 'reader') await reader.cancel();
    controller.abort();
    await vi.advanceTimersByTimeAsync(1);
    try {
      expect(cancels()).toHaveLength(1);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining(
        reason === 'reader' ? { done: true } : { name: 'AbortError' },
      ));
    } finally {
      const request = messages.find(message => message.type === 'fetch-request');
      if (request) deliver({ type: 'fetch-response-end', fetchId: request.fetchId });
      await read;
      reader.releaseLock();
    }
  });

  it.each(['immediate', 'wrong-session', 'timeout', 'cancel'])('settles a full history sync on %s', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'ok' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const reply = (sessionId: string) => deliver({
      type: 'full-sync-response', requestId: 'stream', sessionId,
      messages: [{ id: 'first', role: 'user', content: sessionId + '-history', timestamp: 1 }],
    });
    startAgentRuntime({
      fetch, subscribe: fn => { deliver = fn; },
      postMessage: message => {
        messages.push(message);
        if (message.type === 'sync-mismatch' && reason === 'immediate') reply('chat');
      },
    });
    deliver({ type: 'chat', payload: {
      ...chatPayload(), incrementalSync: { expectedBaseLength: 1, newMessages: [], prefixHash: 'missing' },
    } });
    if (reason === 'wrong-session') {
      reply('unrelated');
      reply('chat');
    }
    if (reason === 'cancel') deliver({ type: 'cancel-session', requestId: 'stream' });
    await vi.advanceTimersByTimeAsync(10_100);
    reply('late');
    await vi.advanceTimersByTimeAsync(50);
    const terminal = messages.map(m => m.type).filter(type => ['error', 'result', 'cancelled'].includes(type));
    const expected = reason === 'cancel' ? 'cancelled' : reason === 'timeout' ? 'error' : 'result';
    expect(terminal).toEqual([expected]);
    if (expected === 'result') {
      expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain('chat-history');
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a cancelled sync remove the waiter of an immediate same-ID retry', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: m => messages.push(m) });
    const send = (sessionId: string) => deliver({ type: 'chat', payload: {
      ...chatPayload(), sessionId, incrementalSync: { expectedBaseLength: 1, prefixHash: 'missing', newMessages: [] },
    } });
    send('old');
    deliver({ type: 'cancel-session', requestId: 'stream' });
    send('new');
    // The old request unwinds before the new full-sync reply reaches the worker.
    await vi.advanceTimersByTimeAsync(0);
    for (const sessionId of ['old', 'new']) {
      deliver({ type: 'full-sync-response', requestId: 'stream', sessionId,
        messages: [{ id: 'one', timestamp: 1, role: 'user', content: sessionId + '-history' }] });
    }
    await vi.advanceTimersByTimeAsync(10_100);
    expect(messages.map(m => m.type).filter(t => ['cancelled', 'result', 'error'].includes(t)))
      .toEqual(['cancelled', 'result']);
    expect(fetch).toHaveBeenCalledOnce();
    expect(String(fetch.mock.calls[0][1]?.body)).toContain('new-history');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates an incremental retry delivered with cancellation of the previous tool', async () => {
    vi.resetModules();
    const { AppendOnlyLog } = await import('@codepapr/core');
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream({ content: 'noted' }, 'stop'))
      .mockResolvedValueOnce(readTool())
      .mockResolvedValueOnce(stream({ content: 'done' }, 'stop'))
      .mockResolvedValueOnce(stream({ content: 'continued' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    const log = new AppendOnlyLog('chat');
    const send = (requestId: string) => deliver({ type: 'chat', payload: {
      ...chatPayload(), requestId, userInput: requestId,
      ...(log.length() ? { incrementalSync: { expectedBaseLength: log.length(), newMessages: [], prefixHash: log.computeHash() } } : {}),
    } });
    const finish = async (id: string) => {
      const outcome = () => messages.find(m =>
        (m.type === 'result' || m.type === 'error' || m.type === 'sync-mismatch') && m.requestId === id);
      await vi.waitFor(() => expect(outcome()).toBeDefined());
      const result = outcome();
      if (result?.type !== 'result') throw new Error(JSON.stringify(result));
      expect(result.deltaMessages.map(message => message.role)).toEqual(['user', 'assistant']);
      await log.appendBatch(result.deltaMessages);
      expect(result.logLength).toBe(log.length());
    };

    send('first');
    await finish('first');
    send('cancelled-tool');
    await vi.waitFor(() => expect(messages.some(m => m.type === 'tool-request')).toBe(true));
    const tool = messages.find(m => m.type === 'tool-request')!;
    // A single sidecar stdin chunk can dispatch both frames before the old
    // Agent finishes appending the interrupted tool's placeholder.
    deliver({ type: 'cancel-session', requestId: 'cancelled-tool' });
    send('retry');
    await finish('retry');
    deliver({ type: 'tool-response', payload: {
      requestId: tool.requestId, toolRequestId: tool.toolRequestId, success: true, result: 'late result',
    } });
    send('next');
    await finish('next');
    const input = String(fetch.mock.calls[3][1]?.body);
    expect(input).toContain('retry');
    expect(input).not.toMatch(/cancelled-tool|late result|tool-read/);
    expect(messages.flatMap(m => m.type === 'result' || m.type === 'error' || m.type === 'cancelled'
      ? [m.type + ':' + m.requestId] : [])).toEqual(['result:first', 'cancelled:cancelled-tool', 'result:retry', 'result:next']);
  });

  it.each(['commit-context-compaction', 'refresh-bootstrap-request'])('releases timers when posting %s fails', async type => {
    vi.resetModules();
    const checkpoint = await import('../store/internals/contextCheckpoint');
    const generation = vi.spyOn(checkpoint, 'maybeGenerateContextCheckpoint').mockResolvedValue({
      modelTier: 'local', insertIndex: 0,
      message: {
        id: 'cp', role: 'assistant', content: '', timestamp: 1, synthetic: true, hidden: true,
        contextCheckpoint: {
          version: 4, summary: 'summary', renderedContent: 'summary', modelName: 'local',
          modelTier: 'local', sourceMessageCount: 1, sourceChars: 8000, generatedAt: 1,
        },
      },
    });
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({
      fetch: async () => stream({ content: 'ok' }, 'stop'),
      subscribe: fn => { deliver = fn; },
      postMessage: message => {
        messages.push(message);
        if (message.type === type) throw new Error('transport disconnected');
        if (message.type === 'commit-context-compaction') {
          deliver({ type: 'commit-context-compaction-response', requestId: message.request.requestId, success: true });
        }
      },
    });
    const payload = chatPayload();
    try {
      deliver({ type: 'chat', payload: {
        ...payload, userInput: 'x'.repeat(8_000), parameters: { ...payload.parameters, maxContextTokens: 1_000 },
      } });
      await vi.waitFor(() => expect(messages.some(m => m.type === 'result')).toBe(true));
      expect(messages.some(m => m.type === type)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      generation.mockRestore();
    }
  });

  it.each(['timeout', 'stop', 'disconnect'])('cancels a tool exactly once on %s after permissions resume', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(readTool())
      .mockResolvedValueOnce(stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({
      fetch,
      subscribe: (handler) => { deliver = handler; },
      postMessage: (message) => {
        messages.push(message);
        if (reason === 'disconnect' && message.type === 'cancel-tool-request') {
          throw new Error('transport disconnected');
        }
        if (message.type === 'tool-request') {
          deliver({ type: 'permission-wait', waiting: true, requestId: 'perm-1' });
          deliver({ type: 'permission-wait', waiting: true, requestId: 'perm-2' });
        }
      },
    });

    const timeoutMs = 100;
    deliver({
      type: 'init',
      payload: {
        settings: toWorkerAgentSettings({
          ...DEFAULT_SETTINGS,
          apiMode: 'custom',
          apiFormat: 'openai',
          apiKey: 'test-key',
          baseURL: 'https://test.invalid',
          model: 'gpt-4o',
          toolIpcTimeoutMs: timeoutMs,
        }),
        workspacePath: '',
        runtime: {},
        toolDefinitions: [{
          name: 'read',
          description: 'Read a file',
          parameters: { type: 'object', properties: {} },
        }],
      },
    });
    deliver({
      type: 'run-app-agent',
      requestId: 'app-run',
      payload: { appId: 'test-app', agentName: 'reader', task: 'Read a file', local: 'read' },
    });

    await vi.waitFor(() => expect(messages.some((message) => message.type === 'tool-request')).toBe(true));
    const toolRequest = messages.find((message) => message.type === 'tool-request');
    const cancels = () => messages.filter((message) => message.type === 'cancel-tool-request');

    deliver({ type: 'permission-wait', waiting: false, requestId: 'perm-1' });
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(cancels()).toEqual([]);

    deliver({ type: 'permission-wait', waiting: false, requestId: 'perm-2' });
    if (reason === 'stop') {
      deliver({ type: 'cancel-app-agent', requestId: 'app-run' });
      expect(cancels()).toHaveLength(1);
    }
    await vi.advanceTimersByTimeAsync(timeoutMs);
    expect(cancels()).toEqual([{
      type: 'cancel-tool-request',
      requestId: 'app-run',
      toolRequestId: toolRequest?.toolRequestId,
    }]);
    const completed = reason === 'stop' ? 'app-agent-error' : 'app-agent-result';
    await vi.waitFor(() => expect(messages.some((message) => message.type === completed)).toBe(true));
  });

  it.each(['finish', 'cancel'])('keeps an approved 600s App command alive until %s', async reason => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    vi.useFakeTimers();
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(stream({ tool_calls: [{
        index: 0, id: 'long', type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command: 'fixture', timeout: 600 }) },
      }] }, 'tool_calls'))
      .mockResolvedValueOnce(stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'init', payload: {
      settings: chatPayload().settings, workspacePath: '/fixture', runtime: {},
      toolDefinitions: [{ name: 'bash', description: 'run', parameters: { type: 'object', properties: {} } }],
    } });
    const requestId = 'app-long';
    deliver({ type: 'run-app-agent', requestId, payload: {
      appId: 'app', agentName: 'builder', task: 'build', local: 'write',
    } });
    const toolRequest = () => messages.find(message => message.type === 'tool-request');
    await vi.waitFor(() => expect(toolRequest()).toBeDefined());
    const toolRequestId = toolRequest()!.toolRequestId;
    const cancelled = () => messages.filter(message => message.type === 'cancel-tool-request');
    deliver({ type: 'permission-wait', waiting: true, requestId: 'approve' });
    await vi.advanceTimersByTimeAsync(reason === 'cancel' ? 800_000 : 80_000);
    deliver({ type: 'permission-wait', waiting: false, requestId: 'approve' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(cancelled()).toEqual([]);
    expect(messages.some(message => message.type === 'app-agent-error')).toBe(false);
    if (reason === 'cancel') {
      deliver({ type: 'cancel-app-agent', requestId });
      expect(cancelled()).toHaveLength(1);
    }
    deliver({ type: 'tool-response', payload: { requestId, toolRequestId, success: true, result: 'ok' } });
    const completed = reason === 'cancel' ? 'app-agent-error' : 'app-agent-result';
    await vi.waitFor(() => expect(messages.some(message => message.type === completed)).toBe(true));
    expect(fetch).toHaveBeenCalledTimes(reason === 'cancel' ? 1 : 2);
  });
});

describe('App Agent model profiles', () => {
  it('honours disabled tiers and keeps parallel runs of the same app on distinct sessions', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    const init = (enabled: boolean, fastModel = 'fast-id') => deliver({
      type: 'init', payload: {
        settings: toWorkerAgentSettings({
          ...DEFAULT_SETTINGS,
          model: 'primary-id', apiMode: 'custom', apiFormat: 'openai', apiKey: 'test-primary',
          baseURL: 'https://opencode.ai/zen/v1',
          appSubAgentModelTier: 'fast', fastModelEnabled: enabled, fastModel,
          fastApiMode: 'custom', fastApiFormat: 'openai', fastApiKey: 'test-fast',
          fastBaseURL: 'https://fast.example.test/v1',
          mentorEnabled: false, mentorModel: 'mentor-id', mentorBaseURL: 'https://mentor.example.test',
        }),
        workspacePath: '/fixture', runtime: {}, toolDefinitions: [],
      },
    });
    const run = (requestId: string, model?: string) => deliver({
      type: 'run-app-agent', requestId, payload: { appId: 'app', agentName: 'reader', task: 'explain', model },
    });
    init(false);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      run('one', 'mentor');
      run('two', 'mentor');
      run('three');
      run('four', 'fast');
    } finally {
      clock.mockRestore();
    }
    const results = () => messages.filter(m => m.type === 'app-agent-result');
    await vi.waitFor(() => expect(results()).toHaveLength(4));
    const ids = fetch.mock.calls.slice(0, 2).map(([, init]) => new Headers(init?.headers).get('x-opencode-session'));
    expect.soft(ids[0]).toBeTruthy();
    expect.soft(ids[0]).not.toBe(ids[1]);
    init(true);
    run('five', 'fast');
    await vi.waitFor(() => expect(results()).toHaveLength(5));
    run('six', 'primary');
    run('seven');
    run('eight', 'primary-id');
    run('nine', 'fast-id');
    await vi.waitFor(() => expect(results()).toHaveLength(9));
    run('invalid', 'unknown-profile');
    init(true, 'primary-id');
    run('ambiguous', 'primary-id');
    await vi.waitFor(() => expect(messages.filter(m => m.type === 'app-agent-error')).toMatchObject([
      { requestId: 'invalid', errorName: 'ModelError', error: expect.stringMatching(/primary/) },
      { requestId: 'ambiguous', errorName: 'ModelError', error: expect.stringMatching(/primary/) },
    ]));
    const primary = 'opencode.ai';
    const fast = 'fast.example.test';
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).hostname))
      .toEqual([primary, primary, primary, primary, fast, primary, fast, primary, fast]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model))
      .toEqual(['primary-id', 'primary-id', 'primary-id', 'primary-id', 'fast-id', 'primary-id', 'fast-id', 'primary-id', 'fast-id']);
  });
});

describe('App Agent project memory', () => {
  it('refreshes the App prefix when a tool description or parameter changes under the same name', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'ok' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    for (const revision of ['first', 'second']) {
      const tool = { name: 'read', description: 'revision-' + revision,
        parameters: { type: 'object', properties: { [revision]: { type: 'string' } } } };
      deliver({ type: 'init', payload: { ...chatPayload(), toolDefinitions: [tool] } });
      deliver({ type: 'run-app-agent', requestId: revision,
        payload: { appId: 'demo', agentName: 'reader', local: 'read', task: 'check' } });
      await vi.waitFor(() => expect(messages.some(m => m.type === 'app-agent-result' && m.requestId === revision)).toBe(true));
    }
    const tools = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).tools[0].function);
    expect(tools.map(tool => tool.description)).toEqual(['revision-first', 'revision-second']);
    expect(Object.keys(tools[1].parameters.properties)).toEqual(['second']);
  });

  it('honours cancellation in the same sidecar frame batch as asynchronous memory setup', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => stream({ content: 'done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAgentRuntime({ fetch, subscribe: fn => { deliver = fn; }, postMessage: message => messages.push(message) });
    deliver({ type: 'init', payload: {
      settings: chatPayload().settings, workspacePath: '/fixture', runtime: {}, toolDefinitions: [],
    } });
    const payload: AppAgentPayload = {
      appId: 'app', agentName: 'assistant', task: 'summarize',
      inheritContext: { projectMemory: true }, projectMemorySection: 'Fixture project memory',
    };
    deliver({ type: 'run-app-agent', requestId: 'first', payload });
    deliver({ type: 'cancel-app-agent', requestId: 'first' });
    deliver({ type: 'run-app-agent', requestId: 'second', payload });
    await vi.waitFor(() => expect(messages.some(m => m.type === 'app-agent-result' && m.requestId === 'second')).toBe(true));
    expect(fetch).toHaveBeenCalledOnce();
    expect(messages.filter(m => 'requestId' in m && m.requestId === 'first')).toMatchObject([
      { type: 'app-agent-error', errorName: 'AbortError' },
    ]);
  });

  it('uses an opted-in run snapshot even when the same Worker has older warmup memory', async () => {
    vi.resetModules();
    const { startAgentRuntime: startAppRuntime } = await import('./agentRuntimeLoop');
    const messages: AgentWorkerToMainMessage[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementation(async () => stream({ content: 'Done' }, 'stop'));
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    startAppRuntime({ fetch, subscribe: (handler) => { deliver = handler; }, postMessage: (message) => messages.push(message) });
    const init = (agentToolProfile: 'default' | 'minimal') => deliver({
      type: 'init',
      payload: {
        settings: toWorkerAgentSettings({
          ...DEFAULT_SETTINGS, apiMode: 'custom', apiFormat: 'openai', apiKey: 'test-key',
          baseURL: 'https://test.invalid', model: 'gpt-4o', agentToolProfile,
        }),
        workspacePath: '/test-workspace',
        runtime: { memorySection: 'Previous workspace project fact.' },
        toolDefinitions: [],
      },
    });
    init('default');

    const run = async (requestId: string, projectMemorySection: string | null, projectMemory = true) => {
      const payload: AppAgentPayload = {
        appId: 'test-app', agentName: 'reader', task: 'Explain the current project',
        inheritContext: { projectMemory }, projectMemorySection,
      };
      deliver({ type: 'run-app-agent', requestId, payload });
      await vi.waitFor(() => expect(messages.some((message) =>
        message.type === 'app-agent-result' && message.requestId === requestId)).toBe(true));
      return JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).messages;
    };

    const first = await run('memory-first', 'Previous workspace project fact.');
    const second = await run('memory-second', 'Updated workspace project fact.');
    const cleared = await run('memory-cleared', null);
    const optedOut = await run('memory-opted-out', 'Updated workspace project fact.', false);
    init('minimal');
    const minimal = await run('memory-minimal', 'Updated workspace project fact.');
    expect(JSON.stringify(first)).toContain('Previous workspace project fact.');
    expect(JSON.stringify(second)).toContain('Updated workspace project fact.');
    expect(JSON.stringify(second)).not.toContain('Previous workspace project fact.');
    expect(JSON.stringify(cleared)).not.toContain('workspace project fact.');
    expect(JSON.stringify(optedOut)).not.toContain('workspace project fact.');
    expect(JSON.stringify(minimal)).not.toContain('workspace project fact.');
    expect(first[0]).toEqual(second[0]);
    expect(second[0]).toEqual(cleared[0]);
    expect(fetch).toHaveBeenCalledTimes(5);
  });
});
