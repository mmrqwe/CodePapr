import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorkerCrashError } from '../agent/WorkerBackedAgent';
import { readStreamStallRecord } from '../utils/streamStallLog';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { normalizeSettings, useAgentStore, type UIMessage } from './agentStore';
import { createAgent, createMainThreadAgent } from './internals/agentFactory';
import { maybeGenerateContextCheckpoint } from './internals/contextCheckpoint';
import { commitContextCheckpoint, forgetContextSurface } from './internals/contextSurfaceStore';
import { saveCurrentProjectState } from './internals/projectSnapshot';
import { isTurnAwaitingHistory, isTurnInFlight, waitForTurnCompletion } from './internals/sendMessage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../utils/verifierRunner', () => ({
  runVerifierSubagent: vi.fn(async () => ({ verdict: { verdict: 'NOT_MET', progress: 0.1, evidence: 'retry' } })),
}));
vi.mock('./internals/agentFactory', async (original) => ({
  ...await original<typeof import('./internals/agentFactory')>(),
  createAgent: vi.fn(),
  createMainThreadAgent: vi.fn(),
}));
vi.mock('./internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('./internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn() }));
vi.mock('./internals/contextSurfaceStore', async (original) => ({
  ...await original<typeof import('./internals/contextSurfaceStore')>(),
  maintainContextSurface: vi.fn(),
  commitContextCheckpoint: vi.fn(async () => ({ compactionId: 'cp', generation: 1 })),
}));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const factory = vi.mocked(createAgent);
const checkpoint = vi.mocked(maybeGenerateContextCheckpoint);
const response = {
  role: 'assistant' as const, content: 'completed',
  cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
};

function gate() {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return { release, pending };
}

function enterWorkspace(workspacePath: string) {
  const messages: UIMessage[] = [{ id: 'prefix', role: 'user', content: workspacePath, timestamp: 1 }];
  set({
    workspacePath,
    sessions: [{ id: 's', name: 's', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's',
    messages,
    sessionMessages: { s: messages },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockImplementation(async (command) => command === 'save_message_batch' ? { revision: 'saved' } : null);
  factory.mockReturnValue(createMockAgent({ chat: async () => response }));
  checkpoint.mockResolvedValue(null);
  set({
    ...useAgentStore.getInitialState(),
    settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false, agentToolProfile: 'minimal' }),
  });
  enterWorkspace('/old');
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

it.each(['准备默认工作区', '读取项目命令'])('%s 时保留发送权并阻止提前确认退出', async (phase) => {
  const delay = gate();
  const isCommand = phase === '读取项目命令';
  if (isCommand) {
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, args) => {
      if (command === 'read_text_file') await delay.pending;
      return fallback(command, args);
    });
  } else {
    set({ workspacePath: '', ensureDefaultWorkspace: async () => { await delay.pending; return null; } });
  }
  const sent = get().sendMessage(isCommand ? '/unknown-cmd' : 'first');
  const finished = vi.fn();
  const completion = waitForTurnCompletion().then(finished);
  try {
    expect(isTurnAwaitingHistory()).toBe(true);
    expect(get().isLoading).toBe(false);
    expect(await get().sendMessage('second')).toBe(false);
    expect(finished).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
  } finally {
    delay.release();
    await sent;
    await completion;
  }
  expect(isTurnAwaitingHistory()).toBe(false);
  expect(isTurnInFlight()).toBe(false);
});

it('完整回复在后台压缩前落盘，压缩结束不会另存新项目', async () => {
  const delay = gate();
  checkpoint.mockImplementationOnce(async () => { await delay.pending; return null; });
  const sent = get().sendMessage('first');
  try {
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    expect(isTurnInFlight()).toBe(true);
    expect(isTurnAwaitingHistory()).toBe(false);
    await waitForAllProjectStateSaves();
    expect(rpc).toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
      workspacePath: '/old', messagesJson: expect.stringContaining('completed'),
    }));
  } finally {
    get().closeWorkspace();
    enterWorkspace('/new');
    delay.release();
    await sent;
  }
  await waitForAllProjectStateSaves();
  expect(rpc).not.toHaveBeenCalledWith('save_project_state', expect.objectContaining({ workspacePath: '/new' }));
});

it.each(['切换项目', '删除会话'])('%s 时主动释放未完成的项目缓存读取，不再启动模型', async (action) => {
  forgetContextSurface('/old', 's');
  const delay = gate();
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (command, ...args) => {
    if (command === 'load_context_surface') await delay.pending;
    return fallback(command, ...args);
  });
  const sent = get().sendMessage('first');
  try {
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_context_surface', expect.anything()));
    if (action === '切换项目') {
      get().closeWorkspace();
      enterWorkspace('/new');
    } else {
      get().deleteSession('s');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(isTurnInFlight()).toBe(false);
  } finally {
    delay.release();
    await sent;
  }
  expect(factory).not.toHaveBeenCalled();
});

it('旧流的迟到事件与响应不得追加到重新打开的同名会话', async () => {
  const delay = gate();
  const started = vi.fn();
  factory.mockReturnValue(createMockAgent({ chat: async (_, emit) => {
    started();
    await delay.pending;
    emit?.({ type: 'assistant-round-start', round: 2 });
    return response;
  } }));
  const sent = get().sendMessage('first');
  try {
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    get().closeWorkspace();
    enterWorkspace('/old');
  } finally {
    delay.release();
    await sent;
  }
  expect(get().messages.map((message) => message.content)).toEqual(['/old']);
  expect(get().conversationStats.primary.calls).toBe(0);
});

it.each(['agent', 'plan'] as const)('queued follow-ups cannot answer a %s question addressed to the user', async (mode) => {
  const question = { header: 'Review', question: 'Continue?' };
  let queued = false;
  const chat = vi.fn(async () => {
    if (!queued) get().queueMessage('s', 'unrelated request', 'unrelated request', 'agent');
    queued = true;
    return mode === 'agent' ? { ...response, question }
      : { ...response, content: '## Decision | Continue?\n1. Yes\n2. No' };
  });
  const agent = createMockAgent({ chat });
  factory.mockReturnValue(agent);
  await get().sendMessage('please ask me', undefined, mode);
  if (mode === 'agent') expect(get().sessionMessages.s.at(-1)?.question).toEqual(question);
  expect(get().queuedMessages.s?.[0]?.paused).toBe(true);
  expect(chat).toHaveBeenCalledOnce();
});

it.each(['stream-only', 'both', 'failed'])('counts usage and measured durations exactly once with %s reporting', async mode => {
  const measured = { newInputTokens: 40, cacheReadTokens: 4, cacheCreationTokens: 3, outputTokens: 7, calls: 2 };
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    emit?.({ type: 'assistant-round-complete', round: 1, content: 'one', durationMs: 125, hasToolCalls: false });
    if (mode === 'failed') throw new Error('no usage sent');
    emit?.({ type: 'request-usage', cumulativeCacheStats: measured });
    return { role: 'assistant', content: 'one', cacheStats: mode === 'both' ? { ...measured, calls: 3 } : undefined };
  } }));
  await get().sendMessage('token totals');
  expect(get().conversationStats.primary).toMatchObject({
    modelRuntimeMs: 125, totalInput: mode === 'failed' ? 0 : 40,
    calls: mode === 'failed' ? 0 : mode === 'both' ? 3 : 2, rounds: mode === 'failed' ? 0 : 1,
  });
});

it('a failed final request accounts for the latest cumulative usage exactly once', async () => {
  const base = { newInputTokens: 30, cacheReadTokens: 5, cacheCreationTokens: 1, outputTokens: 3, calls: 1 };
  const final = { ...base, newInputTokens: 55, outputTokens: 8, calls: 2 };
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    emit?.({ type: 'round-retry', reason: 'empty', attempt: 1, cumulativeCacheStats: base });
    emit?.({ type: 'request-usage', cumulativeCacheStats: final });
    throw new Error('terminal fixture');
  } }));
  await get().sendMessage('show usage');
  expect(get().conversationStats.primary).toMatchObject({ calls: 2, totalInput: 55, totalCacheRead: 5, totalCacheCreation: 1, totalOutput: 8, rounds: 0 });
  expect(get().messages.filter(message => message.role === 'error')).toHaveLength(1);
  expect(get().messages.some(message => message.isStreaming)).toBe(false);
});

it('retrying an interrupted continuation only discards the failed attempt', async () => {
  let duringRetry = '';
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    emit?.({ type: 'reasoning-delta', delta: 'keep this' });
    emit?.({ type: 'content-delta', delta: 'part 1' });
    emit?.({ type: 'round-retry', reason: 'length-continue', attempt: 1 });
    emit?.({ type: 'content-delta', delta: ', part 2' });
    emit?.({ type: 'round-retry', reason: 'length-continue', attempt: 2 });
    emit?.({ type: 'reasoning-delta', delta: ' (discard)' });
    emit?.({ type: 'content-delta', delta: ', interrupted' });
    emit?.({ type: 'stream-restart', attempt: 1 });
    duringRetry = get().messages.at(-1)?.content ?? '';
    emit?.({ type: 'content-delta', delta: ', partial 3' });
    get().cancelMessage();
    throw new DOMException('Stopped', 'AbortError');
  } }));
  await get().sendMessage('continue');
  expect(duringRetry).toBe('part 1, part 2');
  expect(get().messages.at(-1)).toMatchObject({ content: 'part 1, part 2, partial 3', reasoningContent: 'keep this', isStreaming: false });
});

it('retires a failed pass before a rebuilt worker streams into the same bubble', async () => {
  let late: (() => void) | undefined;
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    late = () => {
      emit?.({ type: 'content-delta', delta: 'from crashed worker' });
      emit?.({ type: 'assistant-round-start', round: 2 });
    };
    throw new WorkerCrashError('restart');
  } }));
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    late?.();
    emit?.({ type: 'content-delta', delta: 'completed' });
    return response;
  } }));
  await get().sendMessage('restart');
  expect(factory).toHaveBeenCalledTimes(2);
  expect(get().messages.filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['completed']);
});

it('retires every failed handle and the temporary main thread runtime on successful recovery', async () => {
  vi.useFakeTimers();
  try {
    const destroyed = vi.fn();
    const fallbackDestroyed = vi.fn();
    factory.mockImplementation(() => createMockAgent({
      chat: async () => { throw new WorkerCrashError('synthetic crash'); }, destroy: destroyed,
    }));
    vi.mocked(createMainThreadAgent).mockReturnValueOnce(createMockAgent({
      chat: async () => response, destroy: fallbackDestroyed,
    }));
    const result = get().sendMessage('recover');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toBe(true);
    expect(get().messages.at(-1)?.content).toBe('completed');
    expect(get()._agent).toBeNull();
    expect(fallbackDestroyed).toHaveBeenCalledOnce();
    expect(destroyed).toHaveBeenCalledTimes(factory.mock.calls.length);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['stop', 'failure'] as const)('clears per-message stall diagnostics after %s', async cause => {
  let id = '';
  let waiting: unknown;
  factory.mockReturnValueOnce(createMockAgent({ chat: async (_, emit) => {
    id = get().messages.at(-1)!.id;
    emit?.({ type: 'stream-wait', waitMs: 9_000 });
    waiting = readStreamStallRecord(id);
    if (cause === 'stop') {
      get().cancelMessage();
      throw new DOMException('Stopped', 'AbortError');
    }
    throw new Error('lost');
  } }));
  await get().sendMessage('wait');
  expect(waiting).toMatchObject({ maxWaitMs: 9_000 });
  expect(readStreamStallRecord(id)).toBeUndefined();
});

it('a lost cancel channel cannot leave the session stuck in loading state', async () => {
  const delay = gate();
  const destroy = vi.fn();
  factory.mockReturnValueOnce(createMockAgent({
    chat: async () => { await delay.pending; return response; },
    cancelSession: () => { throw new Error('channel gone'); },
    destroy,
  }));
  vi.useFakeTimers();
  const first = get().sendMessage('stop');
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(() => get().cancelMessage()).not.toThrow();
    expect(get().isLoading).toBe(false);
    expect(get()._agent).toBeNull();
    expect(destroy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(isTurnInFlight()).toBe(false);
  } finally {
    delay.release();
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    await first;
  }
});

it.each(['idle', 'stop', 'close'])('releases a silent, unresponsive agent on %s without admitting late events', async action => {
  const delay = gate();
  const destroy = vi.fn();
  const cancel = vi.fn();
  const started = vi.fn();
  const stuck = createMockAgent({
    cancel, destroy,
    chat: async (_, emit) => {
      started();
      await delay.pending;
      emit?.({ type: 'content-delta', delta: 'late text' });
      return { ...response, content: 'late response' };
    },
  });
  let executing = true;
  stuck.hasInflightToolExecutions = () => executing;
  factory.mockReturnValueOnce(stuck);
  vi.useFakeTimers();
  const first = get().sendMessage('silent');
  try {
    await vi.advanceTimersByTimeAsync(200);
    expect(started).toHaveBeenCalledOnce();
    if (action === 'stop') get().cancelMessage();
    if (action === 'close') get().closeWorkspace();
    await vi.advanceTimersByTimeAsync(330_500);
    // Even explicit stop cannot release a slot while a write is in progress.
    expect(isTurnInFlight()).toBe(true);
    if (action === 'idle') expect(cancel).not.toHaveBeenCalled();
    executing = false;
    await vi.advanceTimersByTimeAsync(action === 'idle' ? 330_500 : 31_000);
    expect(isTurnInFlight()).toBe(false);
    await first;
    expect(get().isLoading).toBe(false);
    expect(destroy).toHaveBeenCalledOnce();
    if (action === 'close') enterWorkspace('/old');
    const send = get().sendMessage('second');
    await vi.advanceTimersByTimeAsync(150);
    await send;
    delay.release();
    await vi.advanceTimersByTimeAsync(100);
    expect(get().messages.at(-1)?.content).toBe('completed');
    expect(get().messages.map(m => m.content).join(' ')).not.toContain('late');
    expect(get().conversationStats.primary.calls).toBe(1);
    expect(factory).toHaveBeenCalledTimes(2);
  } finally {
    delay.release();
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    await first;
  }
});

it.each(['visible', 'hidden'])('stopping during %s worker recovery releases the next turn immediately', async visibility => {
  const doc = Object.assign(new EventTarget(), { visibilityState: visibility });
  const added = vi.spyOn(doc, 'addEventListener');
  const removed = vi.spyOn(doc, 'removeEventListener');
  const chat = vi.fn(async () => { throw new WorkerCrashError('synthetic crash'); });
  factory.mockReturnValueOnce(createMockAgent({ chat }));
  vi.useFakeTimers();
  vi.stubGlobal('document', doc);
  const first = get().sendMessage('stop this turn');
  try {
    await vi.advanceTimersByTimeAsync(80);
    expect(chat).toHaveBeenCalledOnce();
    expect(get().isLoading).toBe(true);
    get().cancelMessage();
    await vi.advanceTimersByTimeAsync(1);
    expect(isTurnInFlight()).toBe(false);
    expect(get().isLoading).toBe(false);
    expect(get().messages.some(m => m.role === 'error')).toBe(false);
    const listeners = (calls: unknown[][]) => calls.filter(([event]) => event === 'visibilitychange').length;
    expect(listeners(removed.mock.calls)).toBe(listeners(added.mock.calls));

    const next = get().sendMessage('another turn');
    await vi.advanceTimersByTimeAsync(100);
    await next;
    expect(get().messages.at(-1)?.content).toBe('completed');
    await vi.advanceTimersByTimeAsync(32_000);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(chat).toHaveBeenCalledOnce();
  } finally {
    get().cancelMessage();
    await vi.advanceTimersByTimeAsync(32_000);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await first;
  }
});

it.each([2, 6])('Goal 第 %i 轮重建时保留已完成的步骤与已提交的摘要，不重复当前输入', async (crashAt) => {
  set({ settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false, goalMaxIterations: crashAt }) });
  let attempt = 0;
  const inputIds: Array<string | undefined> = [];
  factory.mockImplementation(() => createMockAgent({ chat: async (_, emit, _images, userMessageId) => {
    inputIds.push(userMessageId);
    if (++attempt === crashAt) {
      emit?.({ type: 'content-delta', delta: 'partial response' });
      throw new WorkerCrashError('synthetic crash');
    }
    const content = `completed-step-${attempt}`;
    emit?.({ type: 'content-delta', delta: content });
    return { ...response, content };
  } }));
  checkpoint.mockImplementation(async (_, _messages, force) => force ? {
    message: {
      id: 'goal-epoch', role: 'assistant', timestamp: 2, content: '', hidden: true, synthetic: true,
      contextCheckpoint: {
        version: 4, summary: 'summary', renderedContent: 'summary', sourceMessageCount: 1, sourceChars: 10,
        generatedAt: 2, modelName: 'local', modelTier: 'local', compactionId: 'cp', trigger: 'manual',
        skeleton: [{ userId: 'prefix', assistantId: null, q: 'q', a: 'a', droppedToolCalls: 0 }],
      },
    },
    insertIndex: 1, modelTier: 'local',
  } : null);

  await get().sendMessage('/goal finish checks');
  expect(attempt).toBe(crashAt + 1);
  expect(inputIds.at(-1)).toBe(inputIds.at(-2));
  expect(inputIds.at(-1)).toBeTruthy();
  const retryHistory = factory.mock.calls.at(-1)?.[3] ?? [];
  expect(retryHistory.some((message) => message.content === `completed-step-${crashAt - 1}`)).toBe(true);
  expect(retryHistory.some((message) => message.id === inputIds.at(-1))).toBe(false);
  expect(retryHistory.some((message) => message.content === 'partial response')).toBe(false);
  if (crashAt === 6) {
    expect(retryHistory.find((message) => message.id === 'goal-epoch')?.contextCheckpoint?.generation).toBe(1);
  }
  expect(get().conversationStats.primary.calls).toBe(crashAt);
});

it.each(['正常提交', '回执丢失', '提交失败', '已失效的旧句柄'])('第二回合复用运行时时，原回调能正确处理%s', async (outcome) => {
  let iteration = 0;
  let commitError: unknown;
  const stale = outcome === '已失效的旧句柄';
  if (!stale && outcome !== '正常提交') {
    vi.mocked(commitContextCheckpoint).mockRejectedValueOnce(new Error('Channel closed'));
    const fallback = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (command, ...args) => {
      if (command === 'load_context_surface' && outcome === '回执丢失') {
        return { sessionId: 's', generation: 3, parentGeneration: 2, compactionId: 'cp', nodes: [] };
      }
      return fallback(command, ...args);
    });
  }
  const chat = async () => {
    if (++iteration === 2) {
      const retained = get().messages[1].id;
      const commit = factory.mock.calls[0][5]!.onMidLoopCompactionCommit!;
      await Promise.resolve(commit({
        checkpointMessageId: 'checkpoint', insertIndex: 1,
        sourceMessageIds: ['prefix'], retainedMessageIds: [retained],
        checkpointMessage: {
          id: 'checkpoint', role: 'assistant', content: '', timestamp: 2, synthetic: true, hidden: true,
          contextCheckpoint: {
            version: 4, summary: 'summary', renderedContent: 'summary', sourceMessageCount: 1, sourceChars: 10,
            generatedAt: 2, modelName: 'local', modelTier: 'local', compactionId: 'cp', trigger: 'token-limit',
            skeleton: [{ userId: 'prefix', assistantId: null, q: 'q', a: 'a', droppedToolCalls: 0 }],
            tokenStats: { estimatedTokensBefore: 500, estimatedTokensAfter: 100, sourceTokens: 400, checkpointTokens: 60 },
          },
        },
      })).catch((err: unknown) => { commitError = err; });
    }
    return response;
  };
  factory.mockReturnValueOnce(createMockAgent({ chat })).mockReturnValue(createMockAgent({ chat }));
  await get().sendMessage('first');
  if (stale) set({ _agentModel: null });
  await get().sendMessage('second');
  if (stale) {
    expect(factory).toHaveBeenCalledTimes(2);
    expect(commitError).toMatchObject({ name: 'AbortError' });
    expect(commitContextCheckpoint).not.toHaveBeenCalled();
    expect(get().messages.some((message) => message.id === 'checkpoint')).toBe(false);
    return;
  }
  expect(factory).toHaveBeenCalledOnce();
  expect(commitContextCheckpoint).toHaveBeenCalledOnce();
  if (outcome === '提交失败') {
    expect(commitError).toBeInstanceOf(Error);
    expect(get().messages.some((message) => message.id === 'checkpoint')).toBe(false);
  } else {
    expect(commitError).toBeUndefined();
    expect(get().messages[1].contextCheckpoint?.generation).toBe(outcome === '回执丢失' ? 3 : 1);
  }
});

it('late manual compaction cannot restore an evicted session with the next session’s history', async () => {
  const paused = gate();
  checkpoint.mockImplementationOnce(async () => { await paused.pending; return null; });
  set({ _sessionLru: ['s'] });
  const compacting = get().sendMessage('/compact');
  try {
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    for (let i = 0; i < 5; i++) get().newSession();
    // Cache pressure can only evict the prefix once its queued writes settle.
    await waitForAllProjectStateSaves();
    expect(get().sessionMessages.s).toBeUndefined();
    const id = get().activeSessionId!;
    const privateMessages = [{ id: 'other', role: 'user' as const, content: 'other-session-only', timestamp: 9 }];
    set((state) => ({ messages: privateMessages, sessionMessages: { ...state.sessionMessages, [id]: privateMessages } }));
  } finally {
    paused.release();
    await compacting;
  }
  await saveCurrentProjectState(get());
  await waitForAllProjectStateSaves();
  const originalWrites = rpc.mock.calls.filter(([command, args]) =>
    command === 'save_message_batch' && (args as { sessionId?: string }).sessionId === 's');
  expect(JSON.stringify(originalWrites)).not.toContain('other-session-only');
  expect(get().sessionMessages.s).toBeUndefined();
});
