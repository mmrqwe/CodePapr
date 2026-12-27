// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentResponse, IMessage } from '@codepapr/types';
import { Serializer } from '@codepapr/core';
import { createLogFromMessages } from '../store/internals/promptBuilders';
import type { MainToAgentWorkerMessage } from './agentWorkerProtocol';
import {
  AgentDestroyedError,
  WorkerBackedAgent,
  WorkerCrashError,
  type AgentRuntimeStreamEvent,
} from './WorkerBackedAgent';
import { getSubagentRunsForSession, resetSubagentProgress } from '../utils/subagentProgress';
import { chatMessages, createAgent, MockSidecarTransport, MockWorker, useWorkerAgentFixture } from './__test-utils__/workerAgent';
import { usePermissionStore } from '../store/permissionStore';

describe('WorkerBackedAgent', () => {
  useWorkerAgentFixture();

  it('posts an init message with settings/tools/workspace before any chat', () => {
    createAgent();
    const worker = MockWorker.instances[0];
    const initMessage = worker?.messages[0];
    expect(initMessage?.type).toBe('init');
    if (initMessage?.type !== 'init') throw new Error('expected init message');
    expect(initMessage.payload.workspacePath).toBe('/tmp/codepapr-worker-agent-test');
    expect(initMessage.payload.settings.model).toBe('deepseek-test');
    expect(initMessage.payload.toolDefinitions.length).toBeGreaterThan(0);
  });

  it('rejects an undeliverable chat even if the Worker can still answer pings', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    vi.spyOn(worker, 'postMessage').mockImplementationOnce(() => {
      throw new DOMException('Cannot clone request', 'DataCloneError');
    });
    const reply = agent.chat('hello').catch((error: unknown) => error);
    try {
      expect(agent.isCrashed()).toBe(true);
      expect(agent.hasInflightChatRequests()).toBe(false);
      expect(worker.terminated).toBe(true);
      expect(await reply).toBeInstanceOf(WorkerCrashError);
    } finally {
      agent.destroy();
    }
  });

  it('forwards runtime.mode on init and chat; run-app-agent payload carries no dead mode (D-10)', async () => {
    const agent = createAgent([], { mode: 'app' });
    const worker = MockWorker.instances[0];
    const initMessage = worker?.messages[0];
    expect(initMessage?.type).toBe('init');
    if (initMessage?.type !== 'init') throw new Error('expected init message');
    expect(initMessage.payload.runtime.mode).toBe('app');

    const chatPromise = agent.chat('hello');
    const chatMessage = chatMessages(worker)[0];
    expect(chatMessage?.type).toBe('chat');
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');
    expect(chatMessage.payload.runtime.mode).toBe('app');
    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await chatPromise;

    const runPromise = agent.runAppAgent(
      { appId: 'demo', agentName: 'assistant', task: 'read app files' },
      undefined,
      'run-mode',
    );
    const appMessage = worker?.messages.find(
      (m): m is Extract<MainToAgentWorkerMessage, { type: 'run-app-agent' }> =>
        m.type === 'run-app-agent' && m.requestId === 'run-mode',
    );
    // D-10：mode 空转字段已删——handleRunAppAgent 恒以 mode:'agent' 构建，
    // 转发 payload 里不应再出现 mode。
    expect((appMessage?.payload as Record<string, unknown> | undefined)?.mode).toBeUndefined();
    worker?.emit({ type: 'app-agent-result', requestId: 'run-mode', content: 'done' });
    await runPromise;
  });

  it('buffers content and reasoning deltas before flushing them to the UI', async () => {
    const agent = createAgent();
    const events: AgentRuntimeStreamEvent[] = [];
    const response: IAgentResponse = {
      role: 'assistant',
      content: 'AB',
      reasoningContent: 'XY',
    };

    const chatPromise = agent.chat('hello', (event) => events.push(event));
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];

    expect(chatMessage?.type).toBe('chat');
    if (chatMessage?.type !== 'chat') {
      throw new Error('expected chat message');
    }
    const { requestId } = chatMessage.payload;

    worker.emit({ type: 'stream', requestId, event: { type: 'content-delta', delta: 'A' } });
    worker.emit({ type: 'stream', requestId, event: { type: 'content-delta', delta: 'B' } });
    worker.emit({ type: 'stream', requestId, event: { type: 'reasoning-delta', delta: 'X' } });
    worker.emit({ type: 'stream', requestId, event: { type: 'reasoning-delta', delta: 'Y' } });

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(239);
    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual([
      { type: 'content-delta', delta: 'AB' },
      { type: 'reasoning-delta', delta: 'XY' },
    ]);

    worker.emit({ type: 'result', requestId, response, deltaMessages: [], logLength: 0 });
    await expect(chatPromise).resolves.toEqual(response);
  });

  it('flushes very large stream buffers without waiting for the timer', async () => {
    const agent = createAgent();
    const events: AgentRuntimeStreamEvent[] = [];
    const response: IAgentResponse = {
      role: 'assistant',
      content: 'x'.repeat(4096),
    };

    const chatPromise = agent.chat('hello', (event) => events.push(event));
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') {
      throw new Error('expected chat message');
    }
    const { requestId } = chatMessage.payload;

    worker.emit({
      type: 'stream',
      requestId,
      event: { type: 'content-delta', delta: 'x'.repeat(4096) },
    });

    expect(events).toEqual([{ type: 'content-delta', delta: 'x'.repeat(4096) }]);

    worker.emit({ type: 'result', requestId, response, deltaMessages: [], logLength: 0 });
    await expect(chatPromise).resolves.toEqual(response);
  });

  it('preserves interleaved chat and App channels around retries, including a detached App tail', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chatEvents: AgentRuntimeStreamEvent[] = [];
    const appEvents: AgentRuntimeStreamEvent[] = [];
    const chat = agent.chat('chat', event => chatEvents.push(event));
    const frame = transport.messages.find(message => message.type === 'chat')!;
    const app = agent.runAppAgent({ appId: 'app', task: 'test', agentName: 'reader' },
      event => appEvents.push(event), 'app');
    for (const event of [
      { type: 'reasoning-delta', delta: 'think' },
      { type: 'content-delta', delta: '1' },
      { type: 'content-delta', delta: '2' },
      { type: 'reasoning-delta', delta: 'again' },
      { type: 'stream-restart', attempt: 2 },
      { type: 'content-delta', delta: 'tail' },
    ] as const) {
      transport.emit({ type: 'stream', requestId: frame.payload.requestId, event });
      transport.emit({ type: 'app-agent-stream', requestId: 'app', event });
    }
    agent.destroy();
    await Promise.all([expect(chat).rejects.toBeInstanceOf(AgentDestroyedError), expect(app).rejects.toThrow(/destroyed/)]);
    await vi.advanceTimersByTimeAsync(500);
    const expected = [
      { type: 'reasoning-delta', delta: 'think' },
      { type: 'content-delta', delta: '12' },
      { type: 'reasoning-delta', delta: 'again' },
      { type: 'stream-restart', attempt: 2 },
      { type: 'content-delta', delta: 'tail' },
    ];
    expect({ chatEvents, appEvents }).toEqual({ chatEvents: expected, appEvents: expected });
  });

  it('does not replay an App stream tail when its own listener cancels the run', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const listener = vi.fn(() => {
      if (listener.mock.calls.length === 1) agent.cancelAppAgent('app');
    });
    const run = agent.runAppAgent({ appId: 'app', task: 'test', agentName: 'reader' }, listener, 'app');
    const cancelled = expect(run).rejects.toMatchObject({ name: 'AbortError' });
    worker.emit({ type: 'app-agent-stream', requestId: 'app', event: { type: 'content-delta', delta: 'once' } });
    await vi.advanceTimersByTimeAsync(500);
    await cancelled;
    agent.destroy();
    expect(listener).toHaveBeenCalledOnce();
  });

  it('settles a completed turn even when the UI listener throws during the final flush', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const chat = agent.chat('hello', () => { throw new Error('listener is no longer mounted'); });
    const { requestId } = chatMessages(worker)[0].payload;
    worker.emit({ type: 'stream', requestId, event: { type: 'content-delta', delta: 'answer' } });
    const response: IAgentResponse = { role: 'assistant', content: 'answer' };
    expect(() => worker.emit({ type: 'result', requestId, response, deltaMessages: [], logLength: 0 })).not.toThrow();
    expect(agent.hasInflightChatRequests()).toBe(false);
    await expect(chat).resolves.toEqual(response);
    agent.destroy();
  });

  it('preserves the previous log if any message in a compacted epoch is invalid', async () => {
    const original: IMessage = { id: 'old', role: 'user', content: 'old', timestamp: 1 };
    const agent = createAgent([original]);
    const pending = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chat = chatMessages(worker)[0];
    if (chat?.type !== 'chat') throw new Error('expected chat');
    worker.emit({
      type: 'result', requestId: chat.payload.requestId,
      response: { role: 'assistant', content: 'answer' },
      deltaMessages: [], logLength: 2, compacted: true,
      fullMessages: [{ ...original, id: 'new' }, { ...original, id: 'invalid', timestamp: 0 }],
    });
    await expect(pending).rejects.toThrow();
    expect(agent.getSession().logStore.getAllMessages()).toEqual([original]);
  });

  it('replaces its authoritative log with the compacted epoch when the worker reports compaction', async () => {
    const original: IMessage[] = [
      { id: 'u1', role: 'user', content: '旧消息 1', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: '旧回复 1', timestamp: 2 },
      { id: 'u2', role: 'user', content: '旧消息 2', timestamp: 3 },
    ];
    const agent = createAgent(original);
    const response: IAgentResponse = { role: 'assistant', content: '压缩后回复' };

    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') {
      throw new Error('expected chat message');
    }
    const { requestId } = chatMessage.payload;

    const compacted: IMessage[] = [
      { id: 'cp', role: 'user', content: '检查点摘要', timestamp: 9 },
      { id: 'a-new', role: 'assistant', content: '压缩后回复', timestamp: 10 },
    ];
    worker.emit({
      type: 'result',
      requestId,
      response,
      deltaMessages: [],
      logLength: compacted.length,
      compacted: true,
      fullMessages: compacted,
    });
    await expect(chatPromise).resolves.toEqual(response);

    // The authoritative log must be the compacted epoch, not original + deltas.
    expect(agent.getSession().logStore.getAllMessages().map((m) => m.id)).toEqual(['cp', 'a-new']);
  });

  it('replaces its authoritative log when the worker reports prune-only via compacted+fullMessages', async () => {
    const original: IMessage[] = [
      { id: 'u1', role: 'user', content: '旧消息', timestamp: 1 },
      {
        id: 't1',
        role: 'tool',
        content: 'x'.repeat(4000),
        timestamp: 2,
        toolResult: { toolCallId: 'c1', success: true, result: 'x'.repeat(4000) },
      },
    ];
    const agent = createAgent(original);
    const response: IAgentResponse = { role: 'assistant', content: '裁剪后继续' };

    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') {
      throw new Error('expected chat message');
    }

    const pruned: IMessage[] = [
      { id: 'u1', role: 'user', content: '旧消息', timestamp: 1 },
      { id: 't1', role: 'tool', content: '[pruned]', timestamp: 2 },
      { id: 'a-new', role: 'assistant', content: '裁剪后继续', timestamp: 3 },
    ];
    worker.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response,
      deltaMessages: [],
      logLength: pruned.length,
      compacted: true,
      fullMessages: pruned,
    });
    await expect(chatPromise).resolves.toEqual(response);
    expect(agent.getSession().logStore.getAllMessages().map((m) => m.content)).toEqual([
      '旧消息',
      '[pruned]',
      '裁剪后继续',
    ]);
  });

  it('restores the same UTF-8 history on both desktop paths with one serialization per row', () => {
    const row = { id: 'restored-row', role: 'user' as const, content: '旧消息\n🧪', timestamp: 1 };
    const stringify = vi.spyOn(Serializer, 'stringify');
    const agent = createAgent([row]);
    try {
      const direct = createLogFromMessages('restored', [row]);
      const worker = agent.getSession().logStore;
      expect(worker.getContentBytes()).toBe(direct.getContentBytes());
      expect(worker.computeHash()).toBe(direct.computeHash());
      expect(stringify.mock.calls.filter(([input]) => (input as IMessage | undefined)?.id === row.id)).toHaveLength(2);
    } finally {
      stringify.mockRestore();
      agent.destroy();
    }
  });

  it('syncs incrementally on subsequent turns instead of re-sending the full log', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];

    // Turn 1: empty history => full sync (no incrementalSync).
    const chat1 = agent.chat('hello');
    const msg1 = chatMessages(worker)[0];
    if (msg1?.type !== 'chat') throw new Error('expected chat message');
    expect(msg1.payload.requestContext).toBe('snapshot');
    expect(msg1.payload.incrementalSync).toBeUndefined();
    const requestId1 = msg1.payload.requestId;

    const delta1: IMessage[] = [
      { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'r1', timestamp: 2 },
    ];
    worker?.emit({
      type: 'result',
      requestId: requestId1,
      response: { role: 'assistant', content: 'r1' },
      deltaMessages: delta1,
      logLength: 2,
    });
    await chat1;

    // Turn 2: main log length (2) matches the tracked worker length => incremental.
    const chat2 = agent.chat('again');
    const msg2 = chatMessages(worker)[1];
    if (msg2?.type !== 'chat') throw new Error('expected chat message');
    expect(msg2.payload.incrementalSync?.expectedBaseLength).toBe(2);
    expect(msg2.payload.incrementalSync?.newMessages).toEqual([]);
    expect(msg2.payload.messages).toEqual([]);
    const requestId2 = msg2.payload.requestId;

    const delta2: IMessage[] = [
      { id: 'u2', role: 'user', content: 'again', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'r2', timestamp: 4 },
    ];
    worker?.emit({
      type: 'result',
      requestId: requestId2,
      response: { role: 'assistant', content: 'r2' },
      deltaMessages: delta2,
      logLength: 4,
    });
    await chat2;

    expect(agent.getSession().logStore.getAllMessages().map((m) => m.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a2',
    ]);
  });

  it('keeps incremental sync after a cancelled turn (retained coordinate + prefix hash)', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];

    // Turn 1 succeeds: main log = [u1, a1], workerSyncedLength = 2.
    const chat1 = agent.chat('hello');
    const msg1 = chatMessages(worker)[0];
    if (msg1?.type !== 'chat') throw new Error('expected chat message');
    const requestId1 = msg1.payload.requestId;
    worker?.emit({
      type: 'result',
      requestId: requestId1,
      response: { role: 'assistant', content: 'r1' },
      deltaMessages: [
        { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'r1', timestamp: 2 },
      ],
      logLength: 2,
    });
    await chat1;

    // Turn 2 is cancelled mid-flight. The worker cache may hold a stale tail,
    // but the main log is unchanged; the coordinate is retained (5.0.1).
    const chat2 = agent.chat('again');
    const msg2 = chatMessages(worker)[1];
    if (msg2?.type !== 'chat') throw new Error('expected chat message');
    const requestId2 = msg2.payload.requestId;
    agent.cancelSession();
    worker?.emit({ type: 'cancelled', requestId: requestId2 });
    await expect(chat2).rejects.toBeInstanceOf(DOMException);

    // Turn 3 must stay incremental — no full-log clone — and carry the prefix
    // hash so the worker can hash-verify then truncate any stale tail.
    const chat3 = agent.chat('third');
    const msg3 = chatMessages(worker)[2];
    if (msg3?.type !== 'chat') throw new Error('expected chat message');
    expect(msg3.payload.incrementalSync).toBeDefined();
    expect(msg3.payload.incrementalSync?.expectedBaseLength).toBe(2);
    expect(msg3.payload.incrementalSync?.prefixHash).toBeTruthy();
    expect(msg3.payload.messages).toEqual([]);

    const requestId3 = msg3.payload.requestId;
    worker?.emit({
      type: 'result',
      requestId: requestId3,
      response: { role: 'assistant', content: 'r3' },
      deltaMessages: [
        { id: 'u3', role: 'user', content: 'third', timestamp: 3 },
        { id: 'a3', role: 'assistant', content: 'r3', timestamp: 4 },
      ],
      logLength: 4,
    });
    await chat3;
  });

  it('reconstructs request attempts from sidecar provider errors', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const reply = agent.chat('hello');
    const msg = chatMessages(worker)[0];
    if (msg?.type !== 'chat') throw new Error('expected chat message');
    worker.emit({
      type: 'error', requestId: msg.payload.requestId, error: 'offline', errorName: 'ProviderRequestError',
      errorDetails: { provider: 'openai', attempts: 2, maxRetries: 2, retriable: true },
    });
    await expect(reply).rejects.toMatchObject({
      name: 'ProviderRequestError', provider: 'openai', attempts: 2, maxRetries: 2, retriable: true,
    });
  });

  it('keeps incremental sync after an errored turn', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];

    const chat1 = agent.chat('hello');
    const msg1 = chatMessages(worker)[0];
    if (msg1?.type !== 'chat') throw new Error('expected chat message');
    const requestId1 = msg1.payload.requestId;
    worker?.emit({
      type: 'result',
      requestId: requestId1,
      response: { role: 'assistant', content: 'r1' },
      deltaMessages: [
        { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'r1', timestamp: 2 },
      ],
      logLength: 2,
    });
    await chat1;

    // Turn 2 errors. Coordinate retained; next turn stays incremental.
    const chat2 = agent.chat('again');
    const msg2 = chatMessages(worker)[1];
    if (msg2?.type !== 'chat') throw new Error('expected chat message');
    const requestId2 = msg2.payload.requestId;
    worker?.emit({ type: 'error', requestId: requestId2, error: 'boom' });
    await expect(chat2).rejects.toThrow('boom');

    const chat3 = agent.chat('third');
    const msg3 = chatMessages(worker)[2];
    if (msg3?.type !== 'chat') throw new Error('expected chat message');
    expect(msg3.payload.incrementalSync?.expectedBaseLength).toBe(2);
    expect(msg3.payload.messages).toEqual([]);
    const requestId3 = msg3.payload.requestId;
    worker?.emit({
      type: 'result',
      requestId: requestId3,
      response: { role: 'assistant', content: 'r3' },
      deltaMessages: [],
      logLength: 2,
    });
    await chat3;
  });

  it('answers sync-mismatch with the current full session log', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];

    // Turn 1 fills the main log with 2 messages.
    const chat1 = agent.chat('hello');
    const msg1 = chatMessages(worker)[0];
    if (msg1?.type !== 'chat') throw new Error('expected chat message');
    const requestId1 = msg1.payload.requestId;
    worker?.emit({
      type: 'result',
      requestId: requestId1,
      response: { role: 'assistant', content: 'r1' },
      deltaMessages: [
        { id: 'u1', role: 'user', content: 'hello', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'r1', timestamp: 2 },
      ],
      logLength: 2,
    });
    await chat1;

    // Turn 2: worker reports a prefix-hash mismatch (its cache was rewritten by
    // mid-loop compaction and the turn then failed); main must ship the full log.
    const chat2 = agent.chat('again');
    const msg2 = chatMessages(worker)[1];
    if (msg2?.type !== 'chat') throw new Error('expected chat message');
    const requestId2 = msg2.payload.requestId;
    worker?.emit({ type: 'sync-mismatch', requestId: requestId2, sessionId: 'session-1' });
    await vi.advanceTimersByTimeAsync(0);

    const fullSync = worker?.messages.find(
      (m) => m.type === 'full-sync-response' && m.requestId === requestId2
    );
    expect(fullSync).toBeDefined();
    if (fullSync?.type !== 'full-sync-response') throw new Error('expected full-sync-response');
    expect(fullSync.messages.map((m) => m.id)).toEqual(['u1', 'a1']);

    worker?.emit({
      type: 'result',
      requestId: requestId2,
      response: { role: 'assistant', content: 'r2' },
      deltaMessages: [],
      logLength: 2,
    });
    await chat2;
  });

  it('excludes read_image and graph from worker tool definitions when multimodal is off', async () => {
    const agent = createAgent([], { multimodalEnabled: false });
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    const toolNames = chatMessage.payload.toolDefinitions.map((t) => t.name);
    expect(toolNames).not.toContain('read_image');
    expect(toolNames).not.toContain('graph');

    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await chatPromise;
  });

  it('includes read_image in worker tool definitions when multimodal is on', async () => {
    const agent = createAgent([], { multimodalEnabled: true });
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    const toolNames = chatMessage.payload.toolDefinitions.map((t) => t.name);
    expect(toolNames).toContain('read_image');

    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await chatPromise;
  });

  it('excludes websearch/webfetch from worker tool definitions when MCP search is enabled', async () => {
    const agent = createAgent([], { mcpSearch: true });
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    const toolNames = chatMessage.payload.toolDefinitions.map((t) => t.name);
    expect(toolNames).not.toContain('websearch');
    expect(toolNames).not.toContain('webfetch');

    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await chatPromise;
  });

  it('includes websearch/webfetch in worker tool definitions when MCP search is disabled', async () => {
    const agent = createAgent([], { mcpSearch: false });
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    const toolNames = chatMessage.payload.toolDefinitions.map((t) => t.name);
    expect(toolNames).toContain('websearch');
    expect(toolNames).toContain('webfetch');

    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await chatPromise;
  });

  it('declares the worker crashed when heartbeats go unanswered during a request', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    // Attach the rejection handler before advancing timers so the crash
    // rejection fired inside the timer callback is never "unhandled".
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    // Answer one ping so the heartbeat leaves the initial grace window, then
    // go silent: after 15s without a pong the worker is declared crashed.
    await vi.advanceTimersByTimeAsync(5_000);
    worker?.emit({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(21_000);

    expect(agent.isCrashed()).toBe(true);
    expect(worker?.terminated).toBe(true);
    expect(worker?.messages.some((m) => m.type === 'ping')).toBe(true);
    await rejection;
    await expect(chatPromise).rejects.toThrow(/unresponsive/i);
  });

  it('gives a never-answered worker the longer initial grace window', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    // No pong ever arrives, but the first turn gets the 60s initial grace
    // (full-sync + hashing can legitimately block pong replies that long,
    // especially right after a page thaw). Ticks at 5s intervals: the 60s
    // tick is exactly at the limit (not over), the 65s tick declares crash.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(agent.isCrashed()).toBe(false);

    await vi.advanceTimersByTimeAsync(7_000);
    expect(agent.isCrashed()).toBe(true);
    expect(worker?.terminated).toBe(true);
    await rejection;
    await expect(chatPromise).rejects.toThrow(/no heartbeat for 60s/i);
  });

  it('sidecar uses the 15s heartbeat timeout with no WebKit grace window', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chatPromise = agent.chat('hello');
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    expect(agent.isolatedFromWebKit()).toBe(true);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(agent.isCrashed()).toBe(false);

    await vi.advanceTimersByTimeAsync(7_000);
    expect(agent.isCrashed()).toBe(true);
    expect(transport.killed).toBe(true);
    expect(transport.unresponsive).toBe(true);
    await rejection;
    await expect(chatPromise).rejects.toThrow(/no heartbeat for 15s/i);
  });

  it('does not declare the entire sidecar dead while a permission dialog is open', async () => {
    const controller = new AbortController();
    const prompt = usePermissionStore.getState().requestDangerousCommand('test', 'test', undefined, controller.signal)
      .catch(() => false);
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chat = agent.chat('hello').catch(() => undefined);
    try {
      await vi.advanceTimersByTimeAsync(21_000);
      expect(transport.unresponsive).toBe(false);
    } finally {
      controller.abort();
      agent.destroy();
      await Promise.all([chat, prompt]);
    }
  });

  it('sidecar ignore visibilitychange so a hidden page does not thaw the heartbeat', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chatPromise = agent.chat('hello');
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    await vi.advanceTimersByTimeAsync(5_000);
    transport.emit({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(agent.isCrashed()).toBe(false);

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(agent.isCrashed()).toBe(true);
    await rejection;
  });

  it('refreshes the heartbeat baseline when the page becomes visible again', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    // Answer one ping to leave the initial grace window.
    await vi.advanceTimersByTimeAsync(5_000);
    worker?.emit({ type: 'pong' });

    // 12s of silence: within the 15s window.
    await vi.advanceTimersByTimeAsync(12_000);
    expect(agent.isCrashed()).toBe(false);

    // Page thaws (visibilitychange→visible): baseline refreshes. Without the
    // refresh the next tick (total 25s since the pong) would declare a crash.
    document.dispatchEvent(new Event('visibilitychange'));

    await vi.advanceTimersByTimeAsync(17_000);
    expect(agent.isCrashed()).toBe(false);

    // A genuine silence window after the thaw still crashes as expected.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(agent.isCrashed()).toBe(true);
    await rejection;
  });

  it('does not declare a crash when the page is hidden (WKWebView freezes the worker)', async () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden');
    try {
      const agent = createAgent();
      const chatPromise = agent.chat('hello');
      const worker = MockWorker.instances[0];
      const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

      // Answer one ping so the 15s window applies, then stay silent while the
      // page is hidden: the frozen worker cannot answer, which is not a crash.
      await vi.advanceTimersByTimeAsync(5_000);
      worker?.emit({ type: 'pong' });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(agent.isCrashed()).toBe(false);

      // Thaw: baseline refreshes; a genuine silence window now crashes again.
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(21_000);
      expect(agent.isCrashed()).toBe(true);
      await rejection;
    } finally {
      visibility.mockRestore();
    }
  });

  it('does not declare a crash when heartbeat ticks are delayed by suspension', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    await vi.advanceTimersByTimeAsync(5_000);
    worker?.emit({ type: 'pong' });

    // Display sleep / page suspension: wall clock jumps ~61s while no interval
    // callback ran. The stale baseline must not be read as a dead worker.
    vi.setSystemTime(Date.now() + 61_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(agent.isCrashed()).toBe(false);

    // Detection still works after the suspension: real silence past the
    // timeout (baseline was refreshed on the suspension tick) crashes.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(agent.isCrashed()).toBe(false);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(agent.isCrashed()).toBe(true);
    await rejection;
  });

  it('keeps the worker alive while heartbeats are answered', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    // Answer every ping for longer than the crash timeout.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      worker?.emit({ type: 'pong' });
    }
    expect(agent.isCrashed()).toBe(false);

    worker?.emit({
      type: 'result',
      requestId: chatMessage.payload.requestId,
      response: { role: 'assistant', content: 'ok' },
      deltaMessages: [],
      logLength: 0,
    });
    await expect(chatPromise).resolves.toEqual({ role: 'assistant', content: 'ok' });
  });

  it('reports the original crash cause when chat() is called after a crash', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

    worker?.emitError('Simulated OOM');

    await rejection;
    await expect(chatPromise).rejects.toThrow(/Simulated OOM/);

    // A subsequent chat on the same dead agent must carry the original cause,
    // not just a generic "has crashed" message.
    await expect(agent.chat('again')).rejects.toThrow(/Simulated OOM/);
    expect(agent.isCrashed()).toBe(true);
  });

  it('destroy() sends chat cancellation and rejects with AgentDestroyedError', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const worker = MockWorker.instances[0];
    const chatMessage = chatMessages(worker)[0];
    if (chatMessage?.type !== 'chat') throw new Error('expected chat message');

    // 旧实现：destroy 用 WorkerCrashError 拒绝 → 崩溃恢复链重建并重跑整个
    // 回合（非幂等工具副作用重复执行）。销毁是用户主动中断，必须用独立的
    // AgentDestroyedError 区分。
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(AgentDestroyedError);
    agent.destroy();

    await rejection;
    await expect(chatPromise).rejects.toMatchObject({ name: 'AgentDestroyedError' });
    expect(worker.messages.at(-1)).toEqual({
      type: 'cancel-session',
      requestId: chatMessage.payload.requestId,
    });
    expect(agent.isCrashed()).toBe(true);
    expect(worker.terminated).toBe(true);
  });

  it('chat() on a destroyed agent throws AgentDestroyedError (no crash-recovery reuse)', async () => {
    const agent = createAgent();
    agent.destroy();
    await expect(agent.chat('after destroy')).rejects.toMatchObject({
      name: 'AgentDestroyedError',
    });
  });

  // 回归 #2：崩溃/销毁后 worker 已 terminate，任何后续 postMessage（取消、
  // 心跳、工具回包等异步回调）都必须被拦截——向已终止 worker 投递在部分
  // 引擎会抛异常。
  it('does not postMessage to a worker after it crashed', async () => {
    const agent = createAgent();
    // chat 在崩溃时以 WorkerCrashError 拒绝：这里只验证崩溃后的消息行为，
    // 必须显式 catch，否则未处理拒绝会让测试偶发报错（时序敏感）。
    void agent.chat('hello').catch(() => undefined);
    const worker = MockWorker.instances[0];
    if (!worker) throw new Error('expected worker instance');
    const beforeCrash = worker.messages.length;
    expect(beforeCrash).toBeGreaterThan(0);

    worker.emitError('Simulated OOM');
    expect(agent.isCrashed()).toBe(true);
    expect(worker.terminated).toBe(true);

    // 崩溃后仍可能被调用的路径：取消会话 / 取消 app-agent / 销毁
    agent.cancelSession();
    agent.cancelAppAgent('req-1');
    agent.destroy();

    expect(worker.messages.length).toBe(beforeCrash);
  });

  it('keeps an app agent run alive while stream events keep arriving', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'long analysis' },
      undefined,
      'run-1',
    );
    const worker = MockWorker.instances[0];

    // 360s total — beyond the 300s idle window — but a stream event every 10s
    // keeps re-arming the idle timer, so the run must survive.
    for (let i = 0; i < 36; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      worker?.emit({ type: 'pong' });
      worker?.emit({
        type: 'app-agent-stream',
        requestId: 'run-1',
        event: { type: 'content-delta', delta: '.' },
      });
    }

    worker?.emit({ type: 'app-agent-result', requestId: 'run-1', content: 'done' });
    await expect(runPromise).resolves.toEqual({
      content: 'done',
      reasoningContent: undefined,
      steps: undefined,
    });
  });

  it('times out an app agent run after 300s without activity', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'long analysis' },
      undefined,
      'run-2',
    );
    const rejection = expect(runPromise).rejects.toThrow(/no activity for 300s/);
    const worker = MockWorker.instances[0];

    // Keep the heartbeat alive so only the app-agent idle timer fires.
    for (let i = 0; i < 31; i++) {
      await vi.advanceTimersByTimeAsync(10_000);
      worker?.emit({ type: 'pong' });
    }

    await rejection;
  });

  it('extends only the App run executing a long command and restores its limit on failure', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0]!;
    const payload = { appId: 'app', agentName: 'builder', task: 'build' };
    const long = agent.runAppAgent(payload, undefined, 'long').catch(error => error);
    const other = agent.runAppAgent(payload, undefined, 'other').catch(error => error);
    const advance = async (seconds: number) => {
      for (let i = 0; i < seconds; i += 10) {
        await vi.advanceTimersByTimeAsync(10_000);
        worker.emit({ type: 'pong' });
      }
    };
    worker.emit({ type: 'app-agent-stream', requestId: 'long', event: {
      type: 'tool-call-start', toolName: 'bash', toolCallId: 'build', arguments: { timeoutSeconds: 600 },
    } });
    worker.emit({ type: 'tool-host-activity', requestId: 'long', toolRequestId: 'long:1', phase: 'start' });
    await advance(600);
    expect(await other).toMatchObject({ message: expect.stringContaining('no activity for 300s') });
    expect(agent.hasActiveAppAgentRequests()).toBe(true);
    worker.emit({ type: 'tool-host-activity', requestId: 'long', toolRequestId: 'long:1', phase: 'end' });
    worker.emit({ type: 'app-agent-stream', requestId: 'long', event: {
      type: 'tool-call-end', toolName: 'bash', toolCallId: 'build', success: false,
    } });
    await advance(300);
    expect(agent.hasActiveAppAgentRequests()).toBe(false);
    expect(await long).toMatchObject({ message: expect.stringContaining('no activity for 300s') });
  });

  it('preserves the structured error name when the App runtime uses translated messages', async () => {
    const agent = createAgent();
    const run = agent.runAppAgent({ appId: 'app', agentName: 'helper', task: 'help' }, undefined, 'run');
    MockWorker.instances[0]?.emit({
      type: 'app-agent-error', requestId: 'run', errorName: 'ModelError', error: '模型名称未知',
    });
    await expect(run).rejects.toMatchObject({ name: 'ModelError', message: '模型名称未知' });
  });

  it('a missing cancel ACK settles all requests, without extending the deadline for unrelated traffic', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const chat = agent.chat('stop me').catch(error => error.name);
    const app = agent.runAppAgent({ appId: 'a', agentName: 'assistant', task: 'go' }, undefined, 'app-run')
      .catch(error => error.name);
    agent.cancelSession();
    await vi.advanceTimersByTimeAsync(9000);
    worker.emit({ type: 'app-agent-stream', requestId: 'app-run', event: { type: 'content-delta', delta: 'x' } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(agent.isCrashed()).toBe(true);
    expect(agent.hasActiveAppAgentRequests()).toBe(false);
    expect(await chat).toBe('AbortError');
    expect(await app).toBe('WorkerCrashError');
    agent.destroy();
  });

  it('ignores a late result from a cancelled turn after a new turn has started', async () => {
    const agent = createAgent();
    const worker = MockWorker.instances[0];
    const old = agent.chat('cancel').catch(error => error.name);
    agent.cancelSession();
    const next = agent.chat('new');
    const [a, b] = chatMessages(worker);
    worker.emit({
      type: 'result', requestId: a.payload.requestId, response: { role: 'assistant', content: 'stale' },
      deltaMessages: [{ id: 'stale', role: 'assistant', content: 'stale', timestamp: 1 }], logLength: 1,
    });
    worker.emit({
      type: 'result', requestId: b.payload.requestId, response: { role: 'assistant', content: 'new' },
      deltaMessages: [], logLength: 0,
    });
    await expect(next).resolves.toMatchObject({ content: 'new' });
    expect(await old).toBe('AbortError');
    expect(agent.getSession().logStore.length()).toBe(0);
    agent.destroy();
  });

  it('does not retry a cancelled turn when the cancellation post itself throws', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chat = agent.chat('cancel').catch(error => error.name);
    vi.spyOn(transport, 'post').mockImplementationOnce(() => { throw new Error('dead transport'); });
    agent.cancelSession();
    expect(await chat).toBe('AbortError');
    expect(transport.unresponsive).toBe(false);
    agent.destroy();
  });

  it('does not retry a destroyed turn when the final cancellation post throws', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const chat = agent.chat('destroy').catch(error => error);
    vi.spyOn(transport, 'post').mockImplementationOnce(() => { throw new Error('already closed'); });
    agent.destroy();
    expect(await chat).toBeInstanceOf(AgentDestroyedError);
  });

  it('tracks rust-hosted tool activity for the idle watchdog', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'go' },
      undefined,
      'run-host',
    );
    const worker = MockWorker.instances[0];
    expect(agent.hasInflightToolExecutions()).toBe(false);

    worker?.emit({
      type: 'tool-host-activity',
      requestId: 'run-host',
      toolRequestId: 'run-host:1',
      phase: 'start',
    });
    expect(agent.hasInflightToolExecutions()).toBe(true);

    worker?.emit({
      type: 'tool-host-activity',
      requestId: 'run-host',
      toolRequestId: 'run-host:1',
      phase: 'end',
    });
    expect(agent.hasInflightToolExecutions()).toBe(false);

    worker?.emit({ type: 'app-agent-result', requestId: 'run-host', content: 'done' });
    await expect(runPromise).resolves.toMatchObject({ content: 'done' });
  });

  it('drops tool requests after an app-agent run was cancelled', async () => {
    const agent = createAgent();
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'search the web' },
      undefined,
      'run-cancel',
    );
    // Avoid unhandled rejection noise; cancelAppAgent rejects with AbortError.
    runPromise.catch(() => undefined);
    agent.cancelAppAgent('run-cancel');
    const worker = MockWorker.instances[0];

    worker?.emit({
      type: 'tool-request',
      requestId: 'run-cancel',
      toolRequestId: 'run-cancel:1',
      toolName: 'local_time_now',
      arguments: {},
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(worker?.messages.some((m) => m.type === 'tool-response')).toBe(false);
    await expect(runPromise).rejects.toBeInstanceOf(DOMException);
  });

  it('cancelSession 只取消会话，不连带取消在飞的 app-agent（停止按钮语义）', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    chatPromise.catch(() => undefined);
    const runPromise = agent.runAppAgent(
      { appId: 'app-1', agentName: 'assistant', task: 'keep running' },
      undefined,
      'run-keep',
    );
    runPromise.catch(() => undefined);
    const worker = MockWorker.instances[0];
    if (worker) worker.messages.length = 0; // 清掉 init/chat 消息，只看后续

    agent.cancelSession();

    const posted = worker?.messages ?? [];
    expect(posted.some((m) => m.type === 'cancel-session')).toBe(true);
    // 不得发送 cancel-app-agent：停止按钮只停当前回合
    expect(posted.some((m) => m.type === 'cancel-app-agent')).toBe(false);

    // worker 回 cancel ACK 后 app-agent 仍在飞（未被 reject）
    const requestId = posted.find((m) => m.type === 'cancel-session')?.requestId;
    worker?.emit({ type: 'cancelled', requestId: requestId! });
    await vi.advanceTimersByTimeAsync(0);
    expect(agent.hasActiveAppAgentRequests()).toBe(true);
  });

  it('destroy() cancels an App-only agent and leaves another transport running', async () => {
    const transport = new MockSidecarTransport();
    const otherTransport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const otherAgent = createAgent([], { transport: otherTransport });
    const payload = { appId: 'app-1', agentName: 'assistant', task: 'run task' };
    const ownRun = agent.runAppAgent(payload, undefined, 'own-run');
    const otherRun = otherAgent.runAppAgent(payload, undefined, 'other-run');
    const ownRejection = expect(ownRun).rejects.toThrow('Agent was destroyed');

    agent.destroy();

    await ownRejection;
    expect(transport.messages.at(-1)).toEqual({ type: 'cancel-app-agent', requestId: 'own-run' });
    expect(transport.terminated).toBe(true);
    expect(transport.killed).toBe(false);
    expect(otherTransport.messages.some((message) => message.type === 'cancel-app-agent')).toBe(false);
    expect(otherTransport.terminated).toBe(false);
    otherTransport.emit({ type: 'app-agent-result', requestId: 'other-run', content: 'done' });
    await expect(otherRun).resolves.toMatchObject({ content: 'done' });
    otherAgent.destroy();
  });

  it('cancels only the tool owner when App request IDs share a prefix', async () => {
    const transport = new MockSidecarTransport();
    const agent = createAgent([], { transport });
    const payload = { appId: 'app-1', agentName: 'assistant', task: 'run task' };
    const first = agent.runAppAgent(payload, undefined, 'run');
    const other = agent.runAppAgent(payload, undefined, 'run:other');
    const firstRejection = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const otherRejection = expect(other).rejects.toMatchObject({ name: 'AbortError' });
    transport.emit({
      type: 'tool-host-activity',
      requestId: 'run:other',
      toolRequestId: 'run:other:1',
      phase: 'start',
    });

    agent.cancelAppAgent('run');

    await firstRejection;
    expect(agent.hasInflightToolExecutions()).toBe(true);
    agent.cancel();
    await otherRejection;
    expect(agent.hasInflightToolExecutions()).toBe(false);
    agent.destroy();
  });

  it('cancel 同时取消本实例的聊天和 App 请求', async () => {
    const agent = createAgent();
    agent.chat('hello').catch(() => undefined);
    agent
      .runAppAgent(
        { appId: 'app-1', agentName: 'assistant', task: 'kill me' },
        undefined,
        'run-kill',
      )
      .catch(() => undefined);
    const worker = MockWorker.instances[0];
    if (worker) worker.messages.length = 0;

    agent.cancel();

    const posted = worker?.messages ?? [];
    expect(posted.some((m) => m.type === 'cancel-session')).toBe(true);
    expect(posted.some((m) => m.type === 'cancel-app-agent')).toBe(true);
  });

  it('取消 ACK 宽限：worker 未应答时 10s 才硬终止（旧实现 2s 误杀慢同步 worker）', async () => {
    const agent = createAgent();
    const chatPromise = agent.chat('hello');
    const rejection = expect(chatPromise).rejects.toBeInstanceOf(DOMException);
    const worker = MockWorker.instances[0];
    agent.cancel();

    // 2s 时（旧实现终止点）worker 仍存活——大上下文同步 >2s 是正常情况
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker?.terminated).toBe(false);
    expect(agent.isCrashed()).toBe(false);

    // 心跳不能替代当前回合的取消应答
    worker?.emit({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(worker?.terminated).toBe(false);

    // 彻底无响应后 10s 窗口到期 → terminate + crashed
    await vi.advanceTimersByTimeAsync(9000);
    expect(worker?.terminated).toBe(true);
    expect(agent.isCrashed()).toBe(true);
    await rejection;
  });

  it('includes worker diagnostics emitted before a crash', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const agent = createAgent();
      const chatPromise = agent.chat('hello');
      const worker = MockWorker.instances[0];
      const rejection = expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);

      worker?.emit({
        type: 'worker-diagnostic',
        message: 'Unhandled rejection: boom',
        detail: 'worker.ts:10:5',
      });
      worker?.emitError('fatal');

      await rejection;
      expect(warnSpy).toHaveBeenCalledWith(
        '[AgentWorker] diagnostic:',
        'Unhandled rejection: boom (worker.ts:10:5)',
      );
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  describe('子代理进度残留清除', () => {
    beforeEach(() => {
      resetSubagentProgress();
    });

    function subagentStart(requestId: string) {
      return {
        type: 'subagent-progress',
        requestId,
        action: 'start',
        runId: 'mentor-run-1',
        agent: 'mentor',
        prompt: '架构评审',
      } as const;
    }

    async function startChatWithMentorRun(): Promise<{
      agent: WorkerBackedAgent;
      worker: MockWorker;
      requestId: string;
      chatPromise: Promise<IAgentResponse>;
    }> {
      const agent = createAgent();
      const chatPromise = agent.chat('hello');
      const worker = MockWorker.instances[0];
      const chatMessage = chatMessages(worker)[0];
      if (chatMessage?.type !== 'chat') throw new Error('expected chat message');
      worker.emit(subagentStart(chatMessage.payload.requestId));
      expect(getSubagentRunsForSession('session-1')).toHaveLength(1);
      return { agent, worker, requestId: chatMessage.payload.requestId, chatPromise };
    }

    it('complete 帧到达：进度条目即时消失', async () => {
      const { worker, requestId, chatPromise } = await startChatWithMentorRun();

      worker.emit({
        type: 'subagent-progress',
        requestId,
        action: 'complete',
        runId: 'mentor-run-1',
      });
      expect(getSubagentRunsForSession('session-1')).toHaveLength(0);

      worker.emit({
        type: 'result',
        requestId,
        response: { role: 'assistant', content: 'ok' },
        deltaMessages: [],
        logLength: 0,
      });
      await chatPromise;
    });

    it('complete 帧丢失：result 帧兜底收尾，杜绝「永远正在思考」', async () => {
      const { worker, requestId, chatPromise } = await startChatWithMentorRun();

      worker.emit({
        type: 'result',
        requestId,
        response: { role: 'assistant', content: 'ok' },
        deltaMessages: [],
        logLength: 0,
      });
      await chatPromise;
      expect(getSubagentRunsForSession('session-1')).toHaveLength(0);
    });

    it('complete 帧丢失：error 帧兜底收尾', async () => {
      const { worker, requestId, chatPromise } = await startChatWithMentorRun();

      worker.emit({ type: 'error', requestId, error: 'boom' });
      await expect(chatPromise).rejects.toThrow('boom');
      expect(getSubagentRunsForSession('session-1')).toHaveLength(0);
    });

    it('取消 ACK 兜底收尾在飞进度', async () => {
      const { agent, worker, requestId, chatPromise } = await startChatWithMentorRun();

      agent.cancelSession();
      worker.emit({ type: 'cancelled', requestId });
      await expect(chatPromise).rejects.toBeInstanceOf(DOMException);
      expect(getSubagentRunsForSession('session-1')).toHaveLength(0);
    });

    it('worker 崩溃兜底收尾在飞进度', async () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const { worker, chatPromise } = await startChatWithMentorRun();

        worker.emitError('fatal');
        await expect(chatPromise).rejects.toBeInstanceOf(WorkerCrashError);
        expect(getSubagentRunsForSession('session-1')).toHaveLength(0);
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });
});
