import { describe, expect, it, vi } from 'vitest';
import { buildSkillsSection, ToolRegistry } from '@codepapr/core';
import type { IAgentResponse } from '@codepapr/types';
import type { AgentWorkerToMainMessage, MainToAgentWorkerMessage } from './agentWorkerProtocol';
import { WorkerCrashError, type ToolProgressStreamEvent } from './WorkerBackedAgent';
import { chatMessages, createAgent, MockSidecarTransport, MockWorker, useWorkerAgentFixture } from './__test-utils__/workerAgent';

describe('WorkerBackedAgent tool lifecycle', () => {
  useWorkerAgentFixture();

  it.each(['worker', 'sidecar'])('offers only declared App aliases with their grants (%s)', async kind => {
    const transport = kind === 'sidecar' ? new MockSidecarTransport() : undefined;
    const agent = createAgent([], { mode: 'app', transport, skillDefinitions: [{
      name: 'demo', id: 'pkg/demo', displayName: 'Demo', description: 'internal',
      enabled: false, sourcePath: 'skills/demo.md', prompt: 'skill-body',
    }] });
    const port = transport ?? MockWorker.instances[0]!;
    const result = agent.runAppAgent({
      appId: 'demo', task: 'test', agentName: 'reader', local: 'read',
      tools: ['skill', 'skill_load', 'skill_load', 'local_time_now', 'local_time_now', 'write'],
    }, undefined, 'declared');
    port.emit({ type: 'app-agent-result', requestId: 'declared', content: 'ok' });
    await result;
    const context = port.messages.find(m => m.type === 'run-app-agent')!.context;
    expect(context?.toolDefinitions.map(t => t.name).sort()).toEqual(['local_time_now', 'skill_load']);
    expect(context?.runtime.skillDefinitions).toEqual([{
      name: 'demo', id: 'pkg/demo', displayName: 'Demo', enabled: false, sourcePath: 'skills/demo.md',
    }]);
    const warmup = port.messages.find(m => m.type === 'init')!;
    expect(warmup.payload.toolDefinitions.some(t => ['local_time_now', 'skill_load'].includes(t.name))).toBe(false);
  });

  it.each([
    { local: 'read', tools: ['read'], aliases: [] },
    { local: 'read', tools: ['skill'], aliases: [] },
    { local: 'write', tools: [], aliases: [] },
    { local: 'read', tools: undefined, aliases: [] },
    { local: 'none', tools: ['skill_load', 'local_time_now'], aliases: ['local_time_now'] },
    { local: 'read', tools: ['skill_load', 'local_time_now'], aliases: [], minimal: true },
    { local: 'read', tools: ['skill_load', 'local_time_now'], aliases: [], chat: true },
  ] as const)('respects App grants and manifest filters %#', async options => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], {
      mode: 'chat' in options ? 'agent' : 'app', minimal: 'minimal' in options, transport,
    });
    const run = agent.runAppAgent({
      appId: 'demo', task: 'test', agentName: 'reader', local: options.local,
      tools: options.tools && [...options.tools],
    }, undefined, 'filtered');
    transport.emit({ type: 'app-agent-result', requestId: 'filtered', content: 'ok' });
    await run;
    const context = transport.messages.find(m => m.type === 'run-app-agent')!.context!;
    const aliases = context.toolDefinitions.map(t => t.name).filter(name => ['skill', 'skill_load', 'local_time_now'].includes(name));
    expect(aliases).toEqual(options.aliases);
  });

  it.each([false, true])('sends the App skill catalog without the skill bodies (summary=%s)', async skills => {
    const transport = new MockSidecarTransport();
    const skillDefinitions = Array.from({ length: 64 }, (_, index) => ({
      name: 'skill-' + index, description: 'demo-' + index, enabled: index !== 2,
      sourcePath: 'skills/demo-' + index + '.md', prompt: 'skill-body'.repeat(2000),
    }));
    const agent = createAgent([], { mode: 'app', transport, skillDefinitions });
    const run = agent.runAppAgent({
      appId: 'demo', task: 'help', agentName: 'reader', local: 'read',
      tools: ['read'], inheritContext: { skills },
    }, undefined, 'catalog');
    const message = transport.messages.find(m => m.type === 'run-app-agent')!;
    transport.emit({ type: 'app-agent-result', requestId: 'catalog', content: 'ok' });
    await run;
    const context = message.context!;
    expect(context.toolDefinitions.map(tool => tool.name)).toEqual(['read']);
    const size = new TextEncoder().encode(JSON.stringify(message)).byteLength;
    expect(size).toBeLessThan(32_000);
    expect(JSON.stringify(context.runtime)).not.toContain('skill-body');
    expect(context.skillsSection).toBe(
      skills ? buildSkillsSection(skillDefinitions, 'zh-CN') : '',
    );
  });

  it('keeps App model and rules attached to the App owner after a shared sidecar handles Ask', async () => {
    vi.resetModules();
    const { startAgentRuntime } = await import('./agentRuntimeLoop');
    const appPort = new MockSidecarTransport();
    const askPort = new MockSidecarTransport();
    let deliver!: (message: MainToAgentWorkerMessage) => void;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    startAgentRuntime({
      fetch, subscribe: fn => { deliver = fn; },
      postMessage: message => { appPort.emit(message); askPort.emit(message); },
    });
    appPort.post = askPort.post = frame => deliver(structuredClone(frame));
    const app = createAgent([], {
      transport: appPort, mode: 'app', model: 'fixture-app', rulesSection: 'APP_RULES',
      skillDefinitions: [{ name: 'demo', description: 'APP_SKILL', prompt: 'SKILL_BODY' }],
    });
    const ask = createAgent([], { transport: askPort, mode: 'ask', model: 'fixture-chat', rulesSection: 'CHAT_RULES' });
    try {
      await ask.chat('question');
      const call = {
        index: 0, id: 'time-1', type: 'function', function: { name: 'local_time_now', arguments: '{}' },
      };
      fetch.mockImplementationOnce(async () => new Response(
        'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })
          + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ));
      const result = await app.runAppAgent({
        appId: 'demo', agentName: 'reader', task: 'check', local: 'read',
        tools: ['skill_load', 'local_time_now', 'skill', 'write'],
        inheritContext: { projectRules: true, skills: true },
      });
      expect(result.steps).toEqual([expect.objectContaining({ name: 'local_time_now', status: 'success' })]);
      const requests = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
      expect(requests.map(request => request.model)).toEqual(['fixture-chat', 'fixture-app', 'fixture-app']);
      const replies = requests[2].messages.filter((m: { role: string }) => m.role === 'tool');
      expect(replies).toEqual([expect.objectContaining({ tool_call_id: 'time-1', content: expect.stringContaining('unixMs') })]);
      expect(JSON.stringify(requests[1].messages)).toContain('APP_RULES');
      expect(JSON.stringify(requests[1].messages)).toContain('APP_SKILL');
      expect(JSON.stringify(requests[1].messages)).not.toContain('SKILL_BODY');
      expect(JSON.stringify(requests[1].messages)).not.toContain('CHAT_RULES');
      const names = requests.map(request =>
        request.tools.map((t: { function: { name: string } }) => t.function.name).sort());
      expect(names[0]).not.toContain('skill_load');
      expect(names[0]).not.toContain('local_time_now');
      expect(names[1]).toEqual(['local_time_now', 'skill_load']);
    } finally {
      ask.destroy();
      app.destroy();
    }
  });

  it('executes tool requests from app-agent runs and replies with tool-response', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'search the web' },
      undefined,
      'run-tools',
    );
    const worker = MockWorker.instances[0];

    // App-agent runs are tracked in appAgentRequests (not pendingRequests);
    // their tool calls must still be executed instead of silently dropped.
    worker?.emit({
      type: 'tool-request',
      requestId: 'run-tools',
      toolRequestId: 'run-tools:1',
      toolName: 'local_time_now',
      arguments: {},
    });
    await vi.advanceTimersByTimeAsync(0);

    const response = worker?.messages.find(
      (m): m is Extract<MainToAgentWorkerMessage, { type: 'tool-response' }> =>
        m.type === 'tool-response' && m.payload.toolRequestId === 'run-tools:1',
    );
    expect(response?.payload.success).toBe(true);

    worker?.emit({ type: 'app-agent-result', requestId: 'run-tools', content: 'done' });
    await expect(runPromise).resolves.toMatchObject({ content: 'done' });
  });

  it('tracks in-flight tool executions for the idle watchdog (N6)', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'go' },
      undefined,
      'run-tools-n6',
    );
    const worker = MockWorker.instances[0];

    expect(agent.hasInflightToolExecutions()).toBe(false);

    worker?.emit({
      type: 'tool-request',
      requestId: 'run-tools-n6',
      toolRequestId: 'run-tools-n6:1',
      toolName: 'local_time_now',
      arguments: {},
    });

    // tool-request 处理器同步登记执行中工具：响应回来前访问器必须为 true，
    // 供 store 层空闲看门狗据此推迟触发（静默长工具不能被误杀）。
    expect(agent.hasInflightToolExecutions()).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    expect(agent.hasInflightToolExecutions()).toBe(false);

    worker?.emit({ type: 'app-agent-result', requestId: 'run-tools-n6', content: 'done' });
    await expect(runPromise).resolves.toMatchObject({ content: 'done' });
  });

  it('uses supplied call IDs without serializing large arguments and matches old frames by value', async () => {
    const execute = vi.spyOn(ToolRegistry.prototype, 'execute').mockResolvedValue('done');
    const agent = createAgent();
    const chat = agent.chat('go');
    const worker = MockWorker.instances[0];
    const requestId = chatMessages(worker)[0].payload.requestId;
    const value = 'sample-text-'.repeat(24_000);
    const args = { nested: { b: 2, a: 1 }, value };
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      for (const toolCallId of ['first', 'second']) {
        worker.emit({ type: 'stream', requestId, event: {
          type: 'tool-call-start', toolName: 'read', toolCallId, arguments: args,
        } });
      }
      worker.emit({ type: 'tool-request', requestId, toolRequestId: 't2', toolCallId: 'second',
        toolName: 'read', arguments: args });
      const eagerCopies = stringify.mock.calls.filter(([input]) => input === value).length;
      stringify.mockRestore();
      worker.emit({ type: 'tool-request', requestId, toolRequestId: 't1', toolName: 'read',
        arguments: { value, nested: { a: 1, b: 2 } } });
      expect(execute.mock.calls.map(([, , ctx]) => ctx?.toolCallId)).toEqual(['second', 'first']);
      await vi.advanceTimersByTimeAsync(0);
      worker.emit({ type: 'result', requestId, response: { role: 'assistant', content: 'done' }, deltaMessages: [], logLength: 0 });
      await chat;
      expect(eagerCopies).toBe(0);
    } finally {
      stringify.mockRestore();
      execute.mockRestore();
      agent.destroy();
    }
  });

  it.each(['cancel', 'error'] as const)('ignores late tool progress, transforms and replies after %s', async reason => {
    let finish!: (value: unknown) => void;
    let report!: (event: ToolProgressStreamEvent) => void;
    const execute = vi.spyOn(ToolRegistry.prototype, 'execute').mockImplementation((_name, _args, context) => {
      report = (context as { onProgress: typeof report }).onProgress;
      return new Promise(resolve => { finish = resolve; });
    });
    const transformToolResult = vi.fn(async (value: unknown) => value);
    const agent = createAgent([], { transformToolResult });
    const listener = vi.fn();
    const worker = MockWorker.instances[0];
    try {
      const chat = agent.chat('read', listener);
      const requestId = chatMessages(worker)[0].payload.requestId;
      worker.emit({ type: 'tool-request', requestId, toolRequestId: 'delayed', toolName: 'read', arguments: {} });
      if (reason === 'cancel') {
        agent.cancelSession();
        worker.emit({ type: 'cancelled', requestId });
      } else {
        worker.emit({ type: 'error', requestId, error: 'fixture' });
      }
      await expect(chat).rejects.toThrow();
      expect.soft(execute.mock.calls[0][2]?.signal?.aborted).toBe(true);
      const next = agent.chat('continue');
      report({ type: 'tool-call-progress', toolName: 'read', arguments: {}, output: 'late' });
      finish('old output');
      await vi.advanceTimersByTimeAsync(0);
      worker.emit({ type: 'result', requestId: chatMessages(worker)[1].payload.requestId,
        response: { role: 'assistant', content: 'new' }, deltaMessages: [], logLength: 0 });
      await next;
      expect.soft(listener).not.toHaveBeenCalled();
      expect.soft(transformToolResult).not.toHaveBeenCalled();
      expect(worker.messages.filter(frame => frame.type === 'tool-response')).toEqual([]);
    } finally {
      execute.mockRestore();
      agent.destroy();
    }
  });

  it('keeps the original App run on a duplicate id and permits reuse after settlement', async () => {
    const agent = createAgent();
    const task = { appId: 'app', agentName: 'reader', task: 'go' };
    const worker = MockWorker.instances[0];
    const first = agent.runAppAgent(task, undefined, 'same').catch(error => error);
    const duplicate = agent.runAppAgent(task, undefined, 'same').catch(error => error);
    try {
      expect(worker.messages.filter(m => m.type === 'run-app-agent')).toHaveLength(1);
      expect(await duplicate).toBeInstanceOf(Error);
      worker.emit({ type: 'app-agent-result', requestId: 'same', content: 'first' });
      await expect(first).resolves.toMatchObject({ content: 'first' });
      const next = agent.runAppAgent(task, undefined, 'same');
      worker.emit({ type: 'app-agent-result', requestId: 'same', content: 'next' });
      await expect(next).resolves.toMatchObject({ content: 'next' });
    } finally {
      agent.destroy();
    }
  });

  it('releases hosted tool state when a terminal frame arrives before tool-host-activity end', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const task = { appId: 'app', agentName: 'reader', task: 'go' };
    const run = agent.runAppAgent(task, () => agent.cancelAppAgent('app'), 'app');
    worker.emit({ type: 'tool-host-activity', requestId: 'app', toolRequestId: 'app:1', phase: 'start' });
    worker.emit({ type: 'app-agent-stream', requestId: 'app', event: { type: 'content-delta', delta: 'last' } });
    worker.emit({ type: 'app-agent-result', requestId: 'app', content: 'last' });
    await expect(run).resolves.toMatchObject({ content: 'last' });
    expect(agent.hasInflightToolExecutions()).toBe(false);
    expect(worker.messages.some(m => m.type === 'cancel-app-agent')).toBe(false);
    agent.destroy();
  });

  it('treats streamed-but-not-yet-dispatched tool calls as in-flight for the idle watchdog', async () => {
    // 解冻竞态回归：tool-call-start 已随流事件到达主线程、但 tool-request
    // 仍在消息队列排队（睡眠冻结后定时器先于排队消息执行的场景）时，
    // 在飞访问器必须为 true，store 层看门狗据此推迟而不是误杀回合。
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') {
      throw new Error('expected chat message');
    }
    const { requestId } = chatMessage.payload;

    expect(agent.hasInflightToolExecutions()).toBe(false);

    worker.emit({
      type: 'stream',
      requestId,
      event: {
        type: 'tool-call-start',
        toolCallId: 'call-1',
        toolName: 'task',
        arguments: { agent: 'mentor', prompt: 'go' },
      },
    });
    expect(agent.hasInflightToolExecutions()).toBe(true);

    worker.emit({
      type: 'stream',
      requestId,
      event: { type: 'tool-call-end', toolCallId: 'call-1', toolName: 'task', success: true },
    });
    expect(agent.hasInflightToolExecutions()).toBe(false);

    const response: IAgentResponse = { role: 'assistant', content: 'done' };
    worker.emit({ type: 'result', requestId, response, deltaMessages: [], logLength: 0 });
    await expect(chatPromise).resolves.toMatchObject({ content: 'done' });
  });

  it('routes shared sidecar history, compaction and host activity only to the requesting agent', async () => {
    const appPort = new MockSidecarTransport();
    const chatPort = new MockSidecarTransport();
    const appBootstrap = vi.fn(async () => 'app');
    const commit = vi.fn(async () => {});
    const app = createAgent([], { mode: 'app', transport: appPort, onRefreshBootstrap: appBootstrap });
    const chat = createAgent([], {
      transport: chatPort, onRefreshBootstrap: async () => 'chat', onMidLoopCompactionCommit: commit,
    });
    const appRun = app.runAppAgent({ appId: 'a', agentName: 'assistant', task: 'go' }, undefined, 'app-run');
    const chatRun = chat.chat('hello');
    const requestId = chatPort.messages.find(m => m.type === 'chat')!.payload.requestId;
    expect(chatPort.ownsRequest?.(requestId)).toBe(true);
    expect(appPort.ownsRequest?.(requestId)).toBe(false);
    expect(chatPort.ownsRequest?.('app-run')).toBe(false);
    expect(appPort.ownsRequest?.('app-run')).toBe(true);
    const broadcast = (message: AgentWorkerToMainMessage) => {
      appPort.emit(message);
      chatPort.emit(message);
    };
    broadcast({ type: 'sync-mismatch', requestId, sessionId: 'session-1' });
    broadcast({ type: 'refresh-bootstrap-request', requestId, bootstrapRequestId: 'refresh' });
    broadcast({
      type: 'commit-context-compaction', chatRequestId: requestId,
      request: { requestId: 'compact', commit: { checkpointMessage: {} } },
    } as Extract<AgentWorkerToMainMessage, { type: 'commit-context-compaction' }>);
    broadcast({ type: 'tool-host-activity', requestId: 'app-run', toolRequestId: 'tool', phase: 'start' });
    await vi.advanceTimersByTimeAsync(0);
    expect(appBootstrap).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(appPort.messages.filter(m => m.type.endsWith('-response'))).toEqual([]);
    expect(chatPort.messages.filter(m => m.type.endsWith('-response'))).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'full-sync-response', requestId }),
      expect.objectContaining({ type: 'refresh-bootstrap-response', bootstrap: 'chat' }),
      expect.objectContaining({ type: 'commit-context-compaction-response', success: true }),
    ]));
    expect(app.hasInflightToolExecutions()).toBe(true);
    expect(chat.hasInflightToolExecutions()).toBe(false);
    broadcast({ type: 'tool-host-activity', requestId: 'app-run', toolRequestId: 'tool', phase: 'end' });
    broadcast({ type: 'app-agent-result', requestId: 'app-run', content: 'ok' });
    broadcast({ type: 'result', requestId, response: { role: 'assistant', content: 'ok' }, deltaMessages: [], logLength: 0 });
    await Promise.all([appRun, chatRun]);
    expect(appPort.ownsRequest?.('app-run')).toBe(false);
    expect(chatPort.ownsRequest?.(requestId)).toBe(false);
    app.destroy();
    chat.destroy();
  });

  it('aborts in-flight UI tools immediately on runtime failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let signal: AbortSignal | undefined;
    const execute = vi.spyOn(ToolRegistry.prototype, 'execute').mockImplementation((_name, _args, context) => {
      signal = context?.signal;
      return new Promise(resolve => signal?.addEventListener('abort', () => resolve('aborted')));
    });
    const agent = createAgent();
    try {
      const chat = agent.chat('hello');
      const worker = MockWorker.instances[0];
      const requestId = chatMessages(worker)[0].payload.requestId;
      worker.emit({ type: 'tool-request', requestId, toolRequestId: 'tool', toolName: 'read', arguments: {} });
      expect(signal?.aborted).toBe(false);
      worker.emitError('connection lost');
      await expect(chat).rejects.toBeInstanceOf(WorkerCrashError);
      expect(signal?.aborted).toBe(true);
      expect(agent.hasInflightToolExecutions()).toBe(false);
    } finally {
      agent.destroy();
      error.mockRestore();
      execute.mockRestore();
    }
  });
});
