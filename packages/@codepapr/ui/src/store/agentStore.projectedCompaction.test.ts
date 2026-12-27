import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { normalizeSettings, useAgentStore, type UIMessage } from './agentStore';
import { useToastStore } from './toastStore';
import { createAgent } from './internals/agentFactory';
import { maybeGenerateContextCheckpoint } from './internals/contextCheckpoint';
import { forgetContextSurface } from './internals/contextSurfaceStore';
import { runPreCompactCurator } from './internals/memoryTurnPipeline';
import type { CompactionCommitRequest } from '../utils/projectStorage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./internals/agentFactory', async (original) => ({
  ...await original<typeof import('./internals/agentFactory')>(),
  createAgent: vi.fn(),
  createMainThreadAgent: vi.fn(),
}));
vi.mock('./internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('./internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn() }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const factory = vi.mocked(createAgent);
const checkpoint = vi.mocked(maybeGenerateContextCheckpoint);
const response = {
  role: 'assistant' as const, content: 'completed',
  cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
};

const workspacePath = '/projection';
const sessionId = 's';
const marker = {
  id: 'new-cp', role: 'assistant', content: '', hidden: true, synthetic: true, timestamp: 8,
  contextCheckpoint: {
    version: 4, summary: 'first', summaryBlock: 'first', renderedContent: 'first',
    sourceMessageCount: 1, sourceChars: 10, generatedAt: 8, modelName: 'local', modelTier: 'local',
    compactionId: 'cp-id', trigger: 'token-limit', retainedTailStartMessageId: 'keep',
  },
} satisfies UIMessage;

beforeEach(() => {
  vi.clearAllMocks();
  factory.mockReset();
  forgetContextSurface(workspacePath, sessionId);
  const rows: UIMessage[] = ['keep', 'excluded', 'first'].map((id, i) => ({
    id, role: 'user', content: id, timestamp: i + 1,
  }));
  rows.push({ ...marker, id: 'pending', contextCheckpoint: { ...marker.contextCheckpoint!, compactionId: 'pending' } });
  set({
    ...useAgentStore.getInitialState(), workspacePath,
    settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false, agentToolProfile: 'minimal' }),
    sessions: [{ id: sessionId, name: 's', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
    activeSessionId: sessionId, messages: rows, sessionMessages: { [sessionId]: rows },
  });
  rpc.mockImplementation(async (command) => {
    if (command === 'load_context_surface') return {
      sessionId, generation: 0, compactionId: null, parentGeneration: null,
      nodes: ['first', 'keep'].map((messageId, position) => ({ messageId, position, nodeKind: 'conversation' })),
    };
    if (command === 'save_message_batch') return { revision: 'saved' };
    if (command === 'commit_context_compaction') return { compactionId: 'cp-id', generation: 1 };
    return null;
  });
  checkpoint.mockResolvedValue(null);
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

it.each(['conflicting', 'mismatched'])('refuses a %s checkpoint ID before applying or curating a mid-loop marker', async phase => {
  const rejected = vi.fn();
  const id = phase === 'conflicting' ? 'pending' : 'different-id';
  factory.mockImplementation(() => createMockAgent({ chat: async () => {
    const commit = factory.mock.calls[0][5]!.onMidLoopCompactionCommit!;
    await Promise.resolve(commit({
      checkpointMessageId: id, insertIndex: 1, sourceMessageIds: ['first'], retainedMessageIds: ['keep'],
      checkpointMessage: phase === 'conflicting' ? { ...marker, id } : marker,
    })).catch(rejected);
    return response;
  } }));
  await get().sendMessage('try to compact');
  await waitForAllProjectStateSaves();
  expect(rejected).toHaveBeenCalledOnce();
  expect(runPreCompactCurator).not.toHaveBeenCalled();
  expect(rpc.mock.calls.some(([command]) => command === 'commit_context_compaction')).toBe(false);
  const archived = get().sessionMessages[sessionId].filter(row => row.contextCheckpoint);
  expect(archived.map(row => row.contextCheckpoint?.compactionId)).toEqual(['pending']);
});

it.each(['manual', 'turn-end', 'mid-loop'])('%s compaction uses the same selected history as the live session', async phase => {
  factory.mockImplementation(() => createMockAgent({ chat: async () => {
    if (phase === 'mid-loop') {
      const commit = factory.mock.calls[0][5]!.onMidLoopCompactionCommit!;
      await commit({
        checkpointMessageId: marker.id, insertIndex: 1,
        sourceMessageIds: ['first'], retainedMessageIds: ['keep'], checkpointMessage: marker,
      });
    }
    return response;
  } }));
  if (phase !== 'mid-loop') {
    checkpoint.mockResolvedValueOnce({ message: marker, insertIndex: 1, modelTier: 'local' });
  }
  await get().sendMessage(phase === 'manual' ? '/compact' : 'another turn');
  await waitForAllProjectStateSaves();
  const commits = rpc.mock.calls.filter(([command]) => command === 'commit_context_compaction');
  expect(commits).toHaveLength(1);
  const request = JSON.parse((commits[0][1] as { requestJson: string }).requestJson) as CompactionCommitRequest;
  expect(request.checkpointMessageId).toBe('new-cp');
  expect(request.parentCheckpointMessageId).toBeNull();
  expect(request.nodes.slice(0, 2).map(node => node.messageId)).toEqual(['new-cp', 'keep']);
  expect(vi.mocked(runPreCompactCurator).mock.calls[0][0].foldedMessages.map(row => row.id)).toEqual(['first']);
  if (phase !== 'mid-loop') {
    expect(checkpoint.mock.calls[0][1].slice(0, 2).map(row => row.id)).toEqual(['first', 'keep']);
  }
  if (phase === 'turn-end') {
    const rebuilt = factory.mock.calls.at(-1)![3]!;
    expect(rebuilt.map(row => row.id)).not.toContain('pending');
    expect(rebuilt.find(row => row.id === 'new-cp')?.contextCheckpoint?.generation).toBe(1);
  }
  expect(get().messages.map(row => row.id)).toEqual(expect.arrayContaining(['keep', 'excluded', 'first', 'pending', 'new-cp']));
});

it.each(['summary', 'rebuild'])('a failed %s does not turn a delivered answer into a failed request', async phase => {
  useToastStore.getState().clearToasts();
  const pause = vi.fn();
  set({ setQueuePaused: pause, settings: { ...get().settings, lang: 'en' } });
  const agent = createMockAgent({ chat: async () => response });
  factory.mockReturnValueOnce(agent);
  if (phase === 'summary') {
    checkpoint.mockRejectedValueOnce(new Error('summary failed'));
  } else {
    factory.mockImplementationOnce(() => { throw new Error('build failed'); });
    checkpoint.mockResolvedValueOnce({ message: marker, insertIndex: 1, modelTier: 'local' });
  }
  expect(await get().sendMessage('go')).toBe(true);
  expect(get().messages.at(-1)).toMatchObject({ role: 'assistant', content: 'completed' });
  expect(get().messages.some(row => row.role === 'error')).toBe(false);
  expect(get().conversationStats.primary.calls).toBe(1);
  expect(pause).not.toHaveBeenCalledWith(sessionId, true);
  expect(get()._agent).toBe(phase === 'summary' ? agent : null);
  expect(useToastStore.getState().toasts.at(-1)).toMatchObject({
    variant: 'warning', message: expect.stringMatching(/context.*failed/i),
  });
});

it('cancels manual summary generation when its source messages are cleared', async () => {
  let signal: AbortSignal | undefined;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  checkpoint.mockImplementationOnce(async (_settings, _messages, _force, _todo, abortSignal) => {
    signal = abortSignal;
    await pending;
    return null;
  });
  const request = get().sendMessage('/compact');
  try {
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    set({ sessionMessages: { [sessionId]: [] }, messages: [] });
    expect(signal?.aborted).toBe(true);
  } finally {
    finish();
    await request;
  }
  expect(get().messages).toEqual([]);
});

it.each(['en', 'zh-CN', 'zh-TW'] as const)('reports estimated token savings instead of source text size (%s)', async lang => {
  set({ settings: { ...get().settings, lang } });
  checkpoint.mockResolvedValueOnce({
    message: {
      ...marker,
      contextCheckpoint: {
        ...marker.contextCheckpoint, sourceMessageCount: 2, sourceChars: 10240,
        tokenStats: { estimatedTokensBefore: 800, estimatedTokensAfter: 265, sourceTokens: 750, checkpointTokens: 215 },
      },
    },
    insertIndex: 1, modelTier: 'local',
  });
  expect(await get().sendMessage('/compact')).toBe(true);
  const status = get().messages.at(-1)?.content;
  expect(status).toMatch(/535.*token/);
  expect(status).not.toContain('KB');
});
