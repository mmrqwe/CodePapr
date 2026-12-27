import { describe, expect, it, vi } from 'vitest';
import { Agent, PARALLEL_TOOL_CHUNK_SIZE, type AgentOptions, type IRequestBuilder, type ICacheValidator } from './Agent';
import { Session } from './Session';
import { ImmutablePrefix } from '../cache/ImmutablePrefix';
import { AppendOnlyLog } from '../cache/AppendOnlyLog';
import { stripConsumedImages } from '../context/wireShape';
import { MessageFactory } from '../message/Message';
import { ToolRegistry } from '../tool/ToolRegistry';
import type {
  ICacheValidation,
  IChatRequest,
  IChatResponse,
  IChatStreamEvent,
  ILLMProvider,
  IToolCall,
  IToolDefinition,
} from '@codepapr/types';

function makeToolDefinition(name: string): IToolDefinition {
  return {
    name,
    description: `${name} 测试工具`,
    parameters: { type: 'object', properties: {} },
  };
}

function buildAgent(opts: {
  provider: ILLMProvider;
  tools: Array<{ def: IToolDefinition; handler: (args: Record<string, unknown>) => unknown }>;
  toolOutputTruncation?: AgentOptions['toolOutputTruncation'];
  toolContextConfig?: AgentOptions['toolContextConfig'];
}) {
  const registry = new ToolRegistry();
  for (const tool of opts.tools) {
    registry.register(tool.def, async (args) => tool.handler(args));
  }

  const prefix = new ImmutablePrefix({
    systemPrompt: '测试系统提示词',
    tools: opts.tools.map((tool) => tool.def),
    model: 'test-model',
    parameters: {
      temperature: 0.7,
      topP: 1,
    },
  });

  const log = new AppendOnlyLog('test-session');
  const session = new Session({
    sessionId: 'test-session',
    prefix,
    toolRegistry: registry,
    log,
  });

  const requestBuilder: IRequestBuilder = {
    build: (buildOpts) => {
      const messages = buildOpts.appendLog.getAllMessages().slice();
      const request: IChatRequest = {
        messages,
        model: buildOpts.model,
        temperature: buildOpts.temperature,
        tools: buildOpts.tools,
      };
      return request;
    },
    resetLogTracking: vi.fn(),
  };

  const cacheValidator: ICacheValidator = {
    validate: (): ICacheValidation => ({
      prefixCached: false,
      prefixCreated: false,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      newInputTokens: 100,
      outputTokens: 10,
      cacheHitRate: 0,
    }),
  };

  const agent = new Agent({
    session,
    provider: opts.provider,
    providerName: 'openai',
    requestBuilder,
    cacheValidator,
    maxToolRounds: 10,
    toolOutputTruncation: opts.toolOutputTruncation,
    toolContextConfig: opts.toolContextConfig,
  });

  return { agent, log };
}

function responseWithToolCalls(toolCalls: IToolCall[]): IChatResponse {
  return {
    id: 'resp-1',
    choices: [
      {
        message: {
          role: 'assistant',
          content: '',
          toolCalls,
        },
        finishReason: 'tool_calls',
      },
    ],
  };
}

const FINAL_RESPONSE: IChatResponse = {
  id: 'resp-final',
  choices: [
    {
      message: { role: 'assistant', content: 'done' },
      finishReason: 'stop',
    },
  ],
};

/** 首轮返回工具调用，之后返回最终文本收尾。 */
function providerWithOneToolRound(toolCalls: IToolCall[]): ILLMProvider {
  let calls = 0;
  return {
    name: 'mock',
    models: ['test-model'],
    validate: () => true,
    chat: vi.fn(async (): Promise<IChatResponse> => {
      calls += 1;
      return calls === 1 ? responseWithToolCalls(toolCalls) : FINAL_RESPONSE;
    }),
  };
}

function readCall(id: string, path: string): IToolCall {
  return { id, name: 'read', arguments: { relativePath: path } };
}

async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const startedAt = Date.now();
  while (!cond()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('Agent parallel tool execution', () => {
  it('keeps the large-result comparison stable when a runtime digest fails', async () => {
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest').mockRejectedValueOnce(new Error('not supported'));
    try {
      const call = readCall('same', 'report');
      const provider = providerWithOneToolRound([]);
      provider.chat = vi.fn(async () => responseWithToolCalls([call]));
      const { agent } = buildAgent({
        provider, tools: [{ def: makeToolDefinition('read'), handler: () => '结果'.repeat(40_000) }],
        toolOutputTruncation: {},
      });
      const events: IChatStreamEvent[] = [];
      await agent.chat('report', event => events.push(event));
      expect(events).toContainEqual({ type: 'tool-rounds-stopped', reason: 'repetition', rounds: 3 });
      expect(digest).toHaveBeenCalledTimes(3);
    } finally {
      digest.mockRestore();
    }
  });

  it('pairs the completed result when cancelling during a large-result comparison', async () => {
    let release!: (bytes: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>(resolve => { release = resolve; });
    const digest = vi.spyOn(globalThis.crypto.subtle, 'digest').mockReturnValueOnce(pending);
    const provider = providerWithOneToolRound([readCall('large', 'report')]);
    const { agent, log } = buildAgent({
      provider, tools: [{ def: makeToolDefinition('read'), handler: () => 'a'.repeat(70_000) }],
      toolOutputTruncation: {},
    });
    let finished = false;
    const chat = agent.chat('read').then(() => { finished = true; });
    try {
      await waitFor(() => digest.mock.calls.length > 0);
      agent.cancel();
      await waitFor(() => finished, 250);
    } finally {
      release(new ArrayBuffer(32));
      digest.mockRestore();
      await chat;
    }
    expect(provider.chat).toHaveBeenCalledOnce();
    expect(log.getAllMessages().at(-1)?.toolResult).toMatchObject({ toolCallId: 'large', success: true });
  });

  it.each([
    { chars: 120_000, changed: false, spill: true, executions: 3 },
    { chars: 120_000, changed: true, spill: true, executions: 5 },
    { chars: 80_000, changed: true, spill: false, executions: 5 },
    { chars: 80_000, changed: false, spill: false, executions: 3 },
  ])('checks the original $chars-char result for repetition (changed=$changed, spill=$spill)', async sample => {
    const pad = 'x'.repeat(sample.chars / 2);
    let calls = 0;
    let requests = 0;
    const provider = providerWithOneToolRound([]);
    provider.chat = vi.fn(async () => ++requests <= 5
      ? responseWithToolCalls([readCall('r' + requests, 'log.txt')]) : FINAL_RESPONSE);
    const { agent, log } = buildAgent({
      provider,
      tools: [{ def: makeToolDefinition('read'), handler: () => {
        calls++;
        return pad + (sample.changed ? String(calls) : '-') + pad;
      } }],
      toolOutputTruncation: sample.spill ? { spillToDisk: async () => `output-${calls}.txt` } : {},
    });
    const events: IChatStreamEvent[] = [];
    await agent.chat('poll', event => events.push(event));
    expect(calls).toBe(sample.executions);
    expect(events.filter(event => event.type === 'tool-rounds-stopped')).toHaveLength(sample.changed ? 0 : 1);
    const saved = log.getAllMessages().filter(message => message.role === 'tool');
    expect(saved).toHaveLength(sample.executions);
    expect(saved.every(message => message.content.length < sample.chars)).toBe(true);
    if (sample.spill) saved.forEach((message, i) => expect(message.content).toContain(`output-${i + 1}.txt`));
  });

  it('summarizes only text sent by image tools and retains the original image until the next request', async () => {
    const image = { path: '图像.png', mediaType: 'image/png', data: 'QUJD'.repeat(10_000) };
    const result = { path: image.path, __images: [image], nested: { __images: [image] } };
    const call = { id: 'one', name: 'read_image', arguments: { path: image.path } };
    const provider = providerWithOneToolRound([call]);
    const { agent } = buildAgent({
      provider, tools: [{ def: makeToolDefinition(call.name), handler: () => result }],
      toolContextConfig: { defaultMode: 'summary', overrides: {}, summaryMaxChars: 500, autoThresholdChars: 100 },
    });
    const events: IChatStreamEvent[] = [];
    await agent.chat('inspect', event => events.push(event));
    const end = events.find(event => event.type === 'tool-call-end')!;
    expect(end.contextSummary).toContain(`输出 ${end.contextContent!.length} 字符`);
    const redacted = { ...image, data: '' };
    expect(JSON.parse(end.output!)).toEqual({
      path: image.path, __images: [redacted], nested: { __images: [redacted] },
    });
    expect(vi.mocked(provider.chat).mock.calls[1][0].messages.at(-1)?.images?.[0].data.length).toBe(40_000);
  });

  it('stops waiting for a spill on cancellation without dropping completed work or starting another spill', async () => {
    let release!: (path: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const spillToDisk = vi.fn(() => pending);
    const provider = providerWithOneToolRound([readCall('one', 'one'), readCall('two', 'two')]);
    const { agent, log } = buildAgent({
      provider, tools: [{ def: makeToolDefinition('read'), handler: () => 'x'.repeat(5_000) }],
      toolOutputTruncation: { interceptChars: 100, offloadChars: 200, spillToDisk },
    });
    let finished = false;
    const task = agent.chat('read').then(() => { finished = true; });
    try {
      await waitFor(() => spillToDisk.mock.calls.length === 1);
      agent.cancel();
      await waitFor(() => finished, 250);
    } finally {
      release('late.txt');
      await task;
    }
    expect(spillToDisk).toHaveBeenCalledOnce();
    expect(provider.chat).toHaveBeenCalledOnce();
    const tools = log.getAllMessages().filter(message => message.role === 'tool');
    expect(tools.map(message => message.toolResult?.toolCallId)).toEqual(['one', 'two']);
    expect(tools.every(message => message.toolResult?.success && !message.content.includes('late.txt'))).toBe(true);
  });

  it.each(['read', 'write'])('publishes a completed %s before a slower sibling and never publishes it twice', async name => {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const provider = providerWithOneToolRound([
      { id: 'first', name, arguments: { index: 1 } },
      { id: 'second', name, arguments: { index: 2 } },
    ]);
    const handler = vi.fn(async ({ index }) => {
      if (index === 2) { started(); await gate; }
      return { index };
    });
    const { agent, log } = buildAgent({ provider, tools: [{ def: makeToolDefinition(name), handler }] });
    const ends: string[] = [];
    const logged = () => log.getAllMessages().filter(m => m.role === 'tool').map(m => m.toolResult?.toolCallId);
    const run = agent.chat('do both', event => {
      if (event.type === 'tool-call-end') ends.push(event.toolCallId);
    });
    try {
      await waiting;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect([...ends]).toEqual(['first']);
      expect(logged()).toEqual(['first']);
      expect(provider.chat).toHaveBeenCalledOnce();
    } finally {
      release();
      await run;
    }
    expect(ends).toEqual(['first', 'second']);
    expect(logged()).toEqual(ends);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(provider.chat).toHaveBeenCalledTimes(2);
    expect(vi.mocked(provider.chat).mock.calls[1][0].messages.filter(m => m.role === 'tool')
      .map(m => m.toolResult?.toolCallId)).toEqual(ends);
  });

  it.each(['cancel', 'disconnect'])('does not dispatch the next write after %s at the first end event', async action => {
    const provider = providerWithOneToolRound([
      { id: 'done', name: 'write', arguments: { index: 1 } },
      { id: 'unstarted', name: 'write', arguments: { index: 2 } },
    ]);
    const handler = vi.fn(() => ({ saved: true }));
    const { agent, log } = buildAgent({ provider, tools: [{ def: makeToolDefinition('write'), handler }] });
    const events: string[] = [];
    const run = agent.chat('write both', event => {
      if (event.type !== 'tool-call-end') return;
      events.push(event.toolCallId);
      if (event.toolCallId !== 'done') return;
      if (action === 'disconnect') throw new Error('fixture disconnected');
      agent.cancel();
    });
    if (action === 'disconnect') await expect(run).rejects.toThrow('fixture disconnected');
    else await expect(run).resolves.toMatchObject({ cacheStats: { newInputTokens: 100, outputTokens: 10 } });
    expect(handler.mock.calls).toEqual([[{ index: 1 }]]);
    expect(provider.chat).toHaveBeenCalledOnce();
    expect(events).toEqual(action === 'cancel' ? ['done', 'unstarted'] : ['done']);
    expect(log.getAllMessages().filter(m => m.role === 'tool').map(m => m.toolResult)).toMatchObject([
      { toolCallId: 'done', success: true }, { toolCallId: 'unstarted', success: false },
    ]);
  });

  it('keeps completed parallel results in order and never starts the next chunk after cancellation', async () => {
    const calls = Array.from({ length: PARALLEL_TOOL_CHUNK_SIZE + 2 }, (_, i) => readCall(String(i), String(i)));
    const provider = providerWithOneToolRound(calls);
    let release!: () => void;
    const delay = new Promise<void>(resolve => { release = resolve; });
    const handler = vi.fn(async ({ relativePath }) => {
      if (relativePath === '0') await delay;
      return { relativePath };
    });
    const { agent, log } = buildAgent({ provider, tools: [{ def: makeToolDefinition('read'), handler }] });
    const ends: string[] = [];
    const run = agent.chat('read', event => {
      if (event.type !== 'tool-call-end') return;
      ends.push(event.toolCallId);
      if (event.toolCallId === '0') agent.cancel();
    });
    try {
      await waitFor(() => handler.mock.calls.length === PARALLEL_TOOL_CHUNK_SIZE);
      expect([...ends]).toEqual([]);
      expect(log.getAllMessages().some(m => m.role === 'tool')).toBe(false);
    } finally {
      release();
      await run;
    }
    expect(handler).toHaveBeenCalledTimes(PARALLEL_TOOL_CHUNK_SIZE);
    expect(ends).toEqual(calls.map(c => c.id));
    expect(log.getAllMessages().filter(m => m.role === 'tool').map(m => m.toolResult?.success))
      .toEqual(calls.map((_, i) => i < PARALLEL_TOOL_CHUNK_SIZE));
    expect(provider.chat).toHaveBeenCalledOnce();
  });

  it.each([false, true])('only retries a rejected image on the wire and keeps history (current=%s)', async current => {
    const provider = providerWithOneToolRound([]);
    const error = Object.assign(new Error('expected a string'), { status: 400 });
    vi.mocked(provider.chat).mockRejectedValueOnce(error).mockResolvedValueOnce(FINAL_RESPONSE);
    const { agent, log } = buildAgent({ provider, tools: [] });
    const image = { data: 'AAAA', mediaType: 'image/png' };
    await log.appendBatch([MessageFactory.user('old', [image]), MessageFactory.assistant('seen')]);
    const capture = log.startAppendCapture();
    const response = agent.chat('next', undefined, current ? [image] : undefined);
    if (current) {
      await expect(response).resolves.toMatchObject({ content: 'done' });
      const retried = vi.mocked(provider.chat).mock.calls[1][0].messages;
      expect(retried.at(-1)?.content).toBe('next');
      expect(retried.at(-1)?.images).toBeUndefined();
      expect(log.getMessageAt(2)?.images).toEqual([image]);
    } else {
      await expect(response).rejects.toBe(error);
      expect(provider.chat).toHaveBeenCalledOnce();
    }
    expect(capture.replaced).toBe(false);
    expect(log.getMessageAt(0)?.images).toEqual([image]);
  });

  it('forwards every image in a batch to the next request in tool-call order', async () => {
    const provider = providerWithOneToolRound([readCall('a', 'AAAA'), readCall('b', 'BBBB')]);
    const { agent } = buildAgent({
      provider,
      tools: [{
        def: makeToolDefinition('read'),
        handler: ({ relativePath }) => ({ __images: [{ mediaType: 'image/png', data: relativePath }] }),
      }],
    });
    await agent.chat('compare');
    const wire = stripConsumedImages(vi.mocked(provider.chat).mock.calls[1][0].messages);
    expect(wire.flatMap((m) => m.images?.map((i) => i.data) ?? [])).toEqual(['AAAA', 'BBBB']);
  });

  it('does not dispatch a write after cancellation on the start event', async () => {
    const controller = new AbortController();
    const write = vi.fn();
    const { agent, log } = buildAgent({
      provider: providerWithOneToolRound([{ name: 'write', id: 'w', arguments: {} }]),
      tools: [{ def: makeToolDefinition('write'), handler: write }],
    });
    await agent.chat('write', (event) => {
      if (event.type === 'tool-call-start') controller.abort();
    }, undefined, controller.signal);
    expect(write).not.toHaveBeenCalled();
    expect(log.getAllMessages().at(-1)?.toolResult).toMatchObject({ toolCallId: 'w', success: false });
  });

  it.each([
    { value: ['one', 'two'], expected: '["one","two"]' },
    { value: undefined, expected: '{}' },
  ])('keeps $expected consistent in the transcript and model context', async ({ value, expected }) => {
    const { agent, log } = buildAgent({
      provider: providerWithOneToolRound([readCall('a', 'a')]),
      tools: [{ def: makeToolDefinition('read'), handler: () => value }],
    });
    const outputs: unknown[] = [];
    await agent.chat('read', (event) => {
      if (event.type === 'tool-call-end') outputs.push(event.output);
    });
    expect(outputs).toEqual([expected]);
    expect(log.getAllMessages().find((m) => m.role === 'tool')?.content).toBe(expected);
  });

  it('retains the reason of a string rejection from the host', async () => {
    const { agent, log } = buildAgent({
      provider: providerWithOneToolRound([readCall('a', 'a')]),
      tools: [{ def: makeToolDefinition('read'), handler: () => Promise.reject('host error') }],
    });
    await agent.chat('read');
    expect(log.getAllMessages().find((m) => m.role === 'tool')?.content).toContain('host error');
  });

  it.each([
    { tool: 'bash', progress: { updates: [{ id: 'verify', status: 'running' }] } },
    { tool: 'task', progress: { tasks: [{ id: 'verify', title: 'Verify' }] } },
    { tool: 'read', progress: { updates: [{ id: 'verify', summary: 'Checking results' }] } },
  ])('publishes checklist progress before an earlier $tool call and keeps result order', async ({ tool, progress }) => {
    let startWork: () => void = () => {};
    let releaseWork: () => void = () => {};
    const started = new Promise<void>((resolve) => { startWork = resolve; });
    const release = new Promise<void>((resolve) => { releaseWork = resolve; });
    const completion = { updates: [{ id: 'verify', status: 'completed' }] };
    const afterCompletion = { updates: [{ id: 'next', status: 'running' }] };
    const todo = vi.fn(() => ({ ok: true }));
    const provider = providerWithOneToolRound([
      { id: 'slow-work', name: tool, arguments: {} },
      { id: 'show-progress', name: 'todo', arguments: progress },
      { id: 'mark-complete', name: 'todo', arguments: completion },
      { id: 'next-progress', name: 'todo', arguments: afterCompletion },
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition(tool),
          handler: () => {
            startWork();
            return release;
          },
        },
        { def: makeToolDefinition('todo'), handler: todo },
      ],
    });

    const run = agent.chat('Verify the result');
    try {
      await started;
      expect(todo.mock.calls).toEqual([[progress]]);
    } finally {
      releaseWork();
      await run;
    }
    expect(todo.mock.calls).toEqual([[progress], [completion], [afterCompletion]]);
    const toolIds = log.getAllMessages().filter((m) => m.role === 'tool')
      .map((m) => m.toolResult?.toolCallId);
    expect(toolIds).toEqual(['slow-work', 'show-progress', 'mark-complete', 'next-progress']);
  });

  it('does not publish progress scheduled after a question', async () => {
    const todo = vi.fn();
    const { agent, log } = buildAgent({
      provider: providerWithOneToolRound([
        { id: 'ask', name: 'question', arguments: {} },
        { id: 'progress', name: 'todo', arguments: { updates: [{ id: 'verify', status: 'running' }] } },
      ]),
      tools: [
        { def: makeToolDefinition('question'), handler: () => ({ __question: true, question: 'Continue?' }) },
        { def: makeToolDefinition('todo'), handler: todo },
      ],
    });

    await agent.chat('Verify the result');

    expect(todo).not.toHaveBeenCalled();
    const results = log.getAllMessages().filter((m) => m.role === 'tool').map((m) => m.toolResult);
    expect(results).toMatchObject([
      { toolCallId: 'ask', success: true },
      { toolCallId: 'progress', success: false },
    ]);
  });

  it('matches skipped and already executed calls after cancellation changes the execution order', async () => {
    const controller = new AbortController();
    const todo = vi.fn(() => {
      controller.abort();
      return { ok: true };
    });
    const slow = vi.fn();
    const { agent, log } = buildAgent({
      provider: providerWithOneToolRound([
        { id: 'slow-work', name: 'bash', arguments: {} },
        { id: 'progress', name: 'todo', arguments: { updates: [{ id: 'verify', status: 'running' }] } },
      ]),
      tools: [
        { def: makeToolDefinition('bash'), handler: slow },
        { def: makeToolDefinition('todo'), handler: todo },
      ],
    });

    await agent.chat('Verify the result', undefined, undefined, controller.signal);

    expect(todo).toHaveBeenCalledOnce();
    expect(slow).not.toHaveBeenCalled();
    const toolIds = log.getAllMessages().filter((m) => m.role === 'tool')
      .map((m) => m.toolResult?.toolCallId);
    expect(toolIds).toEqual(['slow-work', 'progress']);
  });

  it('executes consecutive parallel-safe calls concurrently', async () => {
    const started: string[] = [];
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const provider = providerWithOneToolRound([
      readCall('call-r1', 'a.txt'),
      readCall('call-r2', 'b.txt'),
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: (args) => {
            started.push(args.relativePath as string);
            return gate.then(() => ({ content: args.relativePath }));
          },
        },
      ],
    });

    const chatPromise = agent.chat('用户输入');
    // 两个 read 必须都已启动（并行），而不是第一个完成后才启动第二个
    await waitFor(() => started.length === 2);
    expect(started.sort()).toEqual(['a.txt', 'b.txt']);
    releaseGate();
    await chatPromise;

    const toolMessages = log.getAllMessages().filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.toolResult?.toolCallId)).toEqual(['call-r1', 'call-r2']);
    expect(toolMessages.every((m) => m.toolResult?.success === true)).toBe(true);
  });

  it('emits all start events of a parallel group before any end event', async () => {
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const events: IChatStreamEvent[] = [];

    const provider = providerWithOneToolRound([
      readCall('call-r1', 'a.txt'),
      readCall('call-r2', 'b.txt'),
    ]);
    const { agent } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: () => gate.then(() => ({ content: 'x' })),
        },
      ],
    });

    const chatPromise = agent.chat('用户输入', (event) => events.push(event));
    await waitFor(() => events.filter((e) => e.type === 'tool-call-start').length === 2);
    releaseGate();
    await chatPromise;

    const startIds = events
      .filter((e): e is Extract<IChatStreamEvent, { type: 'tool-call-start' }> => e.type === 'tool-call-start')
      .map((e) => e.toolCallId);
    const endIds = events
      .filter((e): e is Extract<IChatStreamEvent, { type: 'tool-call-end' }> => e.type === 'tool-call-end')
      .map((e) => e.toolCallId);
    expect(startIds).toEqual(['call-r1', 'call-r2']);
    // end 事件按原始调用顺序落账
    expect(endIds).toEqual(['call-r1', 'call-r2']);
    // 全部 start 先于任何 end
    const firstEndIndex = events.findIndex((e) => e.type === 'tool-call-end');
    const lastStartIndex = events.map((e) => e.type).lastIndexOf('tool-call-start');
    expect(lastStartIndex).toBeLessThan(firstEndIndex);
  });

  it('appends tool messages in original call order when serial tools interleave parallel groups', async () => {
    const provider = providerWithOneToolRound([
      readCall('call-r1', 'a.txt'),
      { id: 'call-w', name: 'write', arguments: { relativePath: 'w.txt', content: 'x' } },
      readCall('call-r2', 'c.txt'),
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: (args) => ({ content: args.relativePath }),
        },
        {
          def: makeToolDefinition('write'),
          handler: () => ({ ok: true }),
        },
      ],
    });

    await agent.chat('用户输入');
    const toolMessages = log.getAllMessages().filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.toolResult?.toolCallId)).toEqual([
      'call-r1',
      'call-w',
      'call-r2',
    ]);
  });

  it('keeps non-safe tools strictly serial', async () => {
    const timeline: string[] = [];
    const provider = providerWithOneToolRound([
      { id: 'call-w1', name: 'write', arguments: { relativePath: 'w1.txt', content: 'x' } },
      { id: 'call-w2', name: 'write', arguments: { relativePath: 'w2.txt', content: 'y' } },
    ]);
    const { agent } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('write'),
          handler: async (args) => {
            timeline.push(`start:${args.relativePath}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
            timeline.push(`end:${args.relativePath}`);
            return { ok: true };
          },
        },
      ],
    });

    await agent.chat('用户输入');
    expect(timeline).toEqual([
      'start:w1.txt',
      'end:w1.txt',
      'start:w2.txt',
      'end:w2.txt',
    ]);
  });

  it('caps concurrency of a parallel group at PARALLEL_TOOL_CHUNK_SIZE', async () => {
    const totalCalls = PARALLEL_TOOL_CHUNK_SIZE + 2;
    const calls = Array.from({ length: totalCalls }, (_, index) =>
      readCall(`call-r${index}`, `f${index}.txt`)
    );
    let active = 0;
    let peak = 0;

    const provider = providerWithOneToolRound(calls);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 15));
            active -= 1;
            return { content: 'x' };
          },
        },
      ],
    });

    await agent.chat('用户输入');
    expect(peak).toBe(PARALLEL_TOOL_CHUNK_SIZE);
    const toolMessages = log.getAllMessages().filter((m) => m.role === 'tool');
    expect(toolMessages).toHaveLength(totalCalls);
    // 落账顺序 = 原始调用顺序
    expect(toolMessages.map((m) => m.toolResult?.toolCallId)).toEqual(
      calls.map((call) => call.id)
    );
  });

  it('still short-circuits on question after a parallel group and placeholders the skipped calls', async () => {
    let tailReadExecuted = false;
    const provider = providerWithOneToolRound([
      readCall('call-r1', 'a.txt'),
      readCall('call-r2', 'b.txt'),
      { id: 'call-q', name: 'question', arguments: { question: '继续吗？', header: '确认' } },
      readCall('call-r3', 'c.txt'),
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: (args) => {
            if (args.relativePath === 'c.txt') tailReadExecuted = true;
            return { content: 'x' };
          },
        },
        {
          def: makeToolDefinition('question'),
          handler: () => ({
            __question: true,
            question: '继续吗？',
            header: '确认',
          }),
        },
      ],
    });

    const result = await agent.chat('用户输入');
    expect(result.question?.question).toBe('继续吗？');
    expect(tailReadExecuted).toBe(false);

    const toolMessages = log.getAllMessages().filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.toolResult?.toolCallId)).toEqual([
      'call-r1',
      'call-r2',
      'call-q',
      'call-r3',
    ]);
    const skipped = toolMessages[3];
    expect(skipped.toolResult?.success).toBe(false);
    expect(skipped.content).toContain('被跳过');
  });

  it('aborts in-flight parallel calls without hanging and records them as failed', async () => {
    const started: string[] = [];
    const controller = new AbortController();
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const provider = providerWithOneToolRound([
      readCall('call-r1', 'a.txt'),
      readCall('call-r2', 'b.txt'),
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: (args) => {
            started.push(args.relativePath as string);
            return gate.then(() => ({ content: 'x' }));
          },
        },
      ],
    });

    const chatPromise = agent.chat('用户输入', undefined, undefined, controller.signal);
    await waitFor(() => started.length === 2);
    controller.abort();
    // 放行 gate 确保不是因为 handler 卡住才结束——中止必须独立生效
    releaseGate();
    const result = await chatPromise;

    expect(result.content).toBe('');
    const toolMessages = log.getAllMessages().filter((m) => m.role === 'tool');
    expect(toolMessages.map((m) => m.toolResult?.toolCallId)).toEqual(['call-r1', 'call-r2']);
    expect(toolMessages.every((m) => m.toolResult?.success === false)).toBe(true);
    // provider 只被调用一轮：中止后不再进入下一轮
    expect(provider.chat).toHaveBeenCalledTimes(1);
  });

  it('executes consecutive task calls concurrently', async () => {
    const started: string[] = [];
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const events: IChatStreamEvent[] = [];

    const provider = providerWithOneToolRound([
      { id: 'call-t1', name: 'task', arguments: { agent: 'explore', prompt: 'a' } },
      { id: 'call-t2', name: 'task', arguments: { agent: 'scout', prompt: 'b' } },
    ]);
    const { agent } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('task'),
          handler: (args) => {
            started.push(args.agent as string);
            return gate.then(() => ({ agent: args.agent, content: 'ok' }));
          },
        },
      ],
    });

    const chatPromise = agent.chat('用户输入', (event) => events.push(event));
    await waitFor(() => started.length === 2);
    expect(started.sort()).toEqual(['explore', 'scout']);
    const startCount = events.filter((e) => e.type === 'tool-call-start').length;
    expect(startCount).toBe(2);
    expect(events.some((e) => e.type === 'tool-call-end')).toBe(false);
    releaseGate();
    await chatPromise;
  });

  it('keeps write serial when adjacent to task', async () => {
    const timeline: string[] = [];
    const provider = providerWithOneToolRound([
      { id: 'call-w', name: 'write', arguments: { relativePath: 'a.txt' } },
      { id: 'call-t', name: 'task', arguments: { agent: 'explore', prompt: 'x' } },
    ]);
    const { agent } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('write'),
          handler: async () => {
            timeline.push('start:write');
            await new Promise((resolve) => setTimeout(resolve, 10));
            timeline.push('end:write');
            return { ok: true };
          },
        },
        {
          def: makeToolDefinition('task'),
          handler: async () => {
            timeline.push('start:task');
            await new Promise((resolve) => setTimeout(resolve, 10));
            timeline.push('end:task');
            return { content: 'ok' };
          },
        },
      ],
    });

    await agent.chat('用户输入');
    expect(timeline).toEqual(['start:write', 'end:write', 'start:task', 'end:task']);
  });

  it('still short-circuits on question after a task group', async () => {
    let tailTaskExecuted = false;
    const provider = providerWithOneToolRound([
      { id: 'call-t1', name: 'task', arguments: { agent: 'explore', prompt: 'a' } },
      { id: 'call-q', name: 'question', arguments: { question: '继续吗？', header: '确认' } },
      { id: 'call-t2', name: 'task', arguments: { agent: 'scout', prompt: 'b' } },
    ]);
    const { agent } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('task'),
          handler: (args) => {
            if (args.agent === 'scout') tailTaskExecuted = true;
            return { content: 'ok' };
          },
        },
        {
          def: makeToolDefinition('question'),
          handler: () => ({
            __question: true,
            question: '继续吗？',
            header: '确认',
          }),
        },
      ],
    });

    const result = await agent.chat('用户输入');
    expect(result.question?.question).toBe('继续吗？');
    expect(tailTaskExecuted).toBe(false);
  });

  it('appends tool image messages after every tool result so the wire shape stays valid', async () => {
    const providerRequests: IChatRequest[] = [];
    let calls = 0;
    const provider: ILLMProvider = {
      name: 'mock',
      models: ['test-model'],
      validate: () => true,
      chat: vi.fn(async (request: IChatRequest): Promise<IChatResponse> => {
        providerRequests.push(request);
        calls += 1;
        return calls === 1
          ? responseWithToolCalls([
              { id: 'call-img', name: 'read', arguments: { relativePath: 'shot.png' } },
              { id: 'call-w', name: 'write', arguments: { relativePath: 'w.txt', content: 'x' } },
            ])
          : FINAL_RESPONSE;
      }),
    };
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: () => ({
            __images: [{ data: 'AAAA', mediaType: 'image/png' }],
            path: 'shot.png',
          }),
        },
        {
          def: makeToolDefinition('write'),
          handler: () => ({ ok: true }),
        },
      ],
    });

    await agent.chat('用户输入');

    // 日志顺序必须是 assistant(tool_calls) → tool → tool → user(images)：
    // 图片消息插在 tool 结果之间会让 OpenAI/DeepSeek 以
    // 「insufficient tool messages following tool_calls message」400 拒绝。
    const messages = log.getAllMessages();
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
      'assistant',
    ]);
    const imageMsg = messages[4];
    expect(imageMsg.content).toContain('Image from tool read');
    expect(imageMsg.images?.length).toBe(1);

    // 下一轮请求：assistant tool_calls 后必须紧跟全部配对 tool 消息，
    // 图片 user 消息只能排在其后。
    const secondRequest = providerRequests[1];
    const assistantIndex = secondRequest.messages.findIndex(
      (m) => m.toolCalls && m.toolCalls.length > 0
    );
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    const toolCallIds = secondRequest.messages[assistantIndex].toolCalls!.map((tc) => tc.id);
    const after = secondRequest.messages.slice(assistantIndex + 1);
    expect(after[0]?.role).toBe('tool');
    expect(after[1]?.role).toBe('tool');
    expect(after[0]?.toolResult?.toolCallId).toBe(toolCallIds[0]);
    expect(after[1]?.toolResult?.toolCallId).toBe(toolCallIds[1]);
    expect(after[2]?.role).toBe('user');
    expect(after[2]?.images?.length).toBe(1);
  });

  it('keeps images after the tool batch and skipped-call placeholders on the question path', async () => {
    let tailReadExecuted = false;
    const provider = providerWithOneToolRound([
      { id: 'call-img', name: 'read', arguments: { relativePath: 'shot.png' } },
      { id: 'call-q', name: 'question', arguments: { question: '继续吗？', header: '确认' } },
      { id: 'call-tail', name: 'read', arguments: { relativePath: 'tail.txt' } },
    ]);
    const { agent, log } = buildAgent({
      provider,
      tools: [
        {
          def: makeToolDefinition('read'),
          handler: (args) => {
            if (args.relativePath === 'tail.txt') {
              tailReadExecuted = true;
              return { content: 'tail' };
            }
            return {
              __images: [{ data: 'AAAA', mediaType: 'image/png' }],
              path: 'shot.png',
            };
          },
        },
        {
          def: makeToolDefinition('question'),
          handler: () => ({ __question: true, question: '继续吗？', header: '确认' }),
        },
      ],
    });

    const result = await agent.chat('用户输入');
    expect(result.question?.question).toBe('继续吗？');
    expect(tailReadExecuted).toBe(false);

    // tool_calls 后必须紧跟全部 tool 消息（含被跳过调用的占位），图片排最后。
    expect(log.getAllMessages().map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'tool',
      'tool',
      'user',
    ]);
    const messages = log.getAllMessages();
    expect(messages[2]?.toolResult?.toolCallId).toBe('call-img');
    expect(messages[3]?.toolResult?.toolCallId).toBe('call-q');
    expect(messages[4]?.toolResult?.toolCallId).toBe('call-tail');
    expect(messages[4]?.toolResult?.success).toBe(false);
    expect(messages[5]?.images?.length).toBe(1);
  });
});
