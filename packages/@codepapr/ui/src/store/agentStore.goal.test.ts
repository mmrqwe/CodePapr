import { GoalRunner } from '@codepapr/core';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgentRuntimeHandle } from '../agent/WorkerBackedAgent';
import { describeImagesWithFastModel } from '../utils/visionOffload';
import { runVerifierSubagent } from '../utils/verifierRunner';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { flushPendingConversationState, normalizeSettings, useAgentStore } from './agentStore';
import { useGoalStore } from './goalStore';
import { createAgent } from './internals/agentFactory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../utils/visionOffload', async (original) => ({
  ...await original<typeof import('../utils/visionOffload')>(),
  describeImagesWithFastModel: vi.fn(async () => 'blue control in screenshot'),
}));
vi.mock('../utils/verifierRunner', () => ({
  runVerifierSubagent: vi.fn(async () => ({ verdict: { verdict: 'NOT_MET', progress: 0.1, evidence: 'retry' } })),
}));
vi.mock('./internals/agentFactory', async (original) => ({
  ...await original<typeof import('./internals/agentFactory')>(),
  createAgent: vi.fn(),
}));
vi.mock('./internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('./internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn().mockResolvedValue(null) }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const factory = vi.mocked(createAgent);
const response = {
  role: 'assistant' as const, content: 'Completed with all required files.',
  cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
};

beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockImplementation(async (command) => command === 'save_message_batch' ? { revision: 'saved' } : null);
  factory.mockReturnValue(createMockAgent({ chat: async () => response }));
  const messages = [{ id: 'prefix', role: 'user' as const, content: 'prefix', timestamp: 1 }];
  set({
    ...useAgentStore.getInitialState(),
    settings: normalizeSettings({
      apiKey: 'sk-test', fastModelEnabled: false, lang: 'en', multimodalEnabled: true, goalMaxIterations: 2,
    }),
    workspacePath: '/old',
    sessions: [{ id: 's', name: 's', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's', messages, sessionMessages: { s: messages },
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

it.each([
  ['en', 'Enter a goal or a check'],
  ['zh-TW', '請輸入目標或驗證條件'],
  ['zh-CN', '请输入目标或验证条件'],
] as const)('shows /goal usage in %s without starting a model or running a command', async (lang, expected) => {
  set({ settings: { ...get().settings, lang } });
  expect(await get().sendMessage('/goal')).toBe(false);
  const help = get().messages.at(-1)?.content;
  expect(help).toContain(expected);
  expect(help).toContain('exec:npm test');
  expect(help).toContain('Ask');
  expect(factory).not.toHaveBeenCalled();
  expect(rpc.mock.calls.map(([method]) => method)).not.toContain('run_workspace_command');
});

it('sends the entire user goal to the worker and verifier when it contains a literal acceptance label', async () => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  const text = '整理说明（验收: 字段原样保留）并改正示例';
  expect(await get().sendMessage('/goal --strict ' + text)).toBe(true);
  expect(chat.mock.calls[0][0]).toContain(text);
  expect(vi.mocked(runVerifierSubagent).mock.calls[0][1]).toMatchObject({ goalText: text, strictness: 'strict' });
  const state = rpc.mock.calls.filter(([command]) => command === 'write_text_file');
  expect(state.at(-1)?.[1]).toMatchObject({ content: expect.stringContaining(text) });
});

it('a failed goal remains consumed, pauses follow-ups and reports the error only to its owner', async () => {
  set({ settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false, lang: 'en' }) });
  const goal = vi.spyOn(GoalRunner.prototype, 'run').mockImplementationOnce(async () => {
    get().queueMessage('s', 'after failure', 'after failure', 'agent');
    const other = { id: 'other', name: 'Other', provider: 'deepseek' as const, model: 'm', createdAt: 3, updatedAt: 3 };
    set((state) => ({
      sessions: [...state.sessions, other],
      sessionMessages: { ...state.sessionMessages, other: [] },
      activeSessionId: 'other',
      messages: [],
    }));
    throw 'fixture failure';
  });
  try {
    const accepted = await get().sendMessage('/goal finish checks');
    expect(goal).toHaveBeenCalledOnce();
    expect(accepted).toBe(true);
    expect(get().messages).toEqual([]);
    expect(get().sessionMessages.other).toEqual([]);
    expect(get().sessionMessages.s.filter((message) => message.role === 'user')).toHaveLength(2);
    expect(get().sessionMessages.s.at(-1)).toMatchObject({ role: 'error', content: expect.stringContaining('fixture failure') });
    expect(get().sessionMessages.s.some((message) => message.isStreaming)).toBe(false);
    expect(get().queuedMessages.s?.[0]?.paused).toBe(true);
    expect(get().isLoading).toBe(false);
  } finally {
    goal.mockRestore();
  }
});

it.each(['error', 'limit_exceeded', 'interrupted', 'awaiting_input'] as const)(
  'a goal that ends with %s pauses pending work',
  async (status) => {
    const goal = vi.spyOn(GoalRunner.prototype, 'run').mockImplementationOnce(async function (this: GoalRunner) {
      get().queueMessage('s', 'wait for the user', 'wait for the user', 'agent');
      return { ...this.getState(), status };
    });
    try {
      expect(await get().sendMessage('/goal finish checks')).toBe(true);
      expect(goal).toHaveBeenCalledOnce();
      expect(get().queuedMessages.s?.[0]?.paused).toBe(true);
      expect(get().isLoading).toBe(false);
    } finally {
      goal.mockRestore();
    }
  },
);

it.each(['native', 'offload'] as const)('sends the %s image and attached text only on the first pass and keeps non-streamed replies', async (route) => {
  const profile = { ...get().settings.modelProfiles[0], apiKey: 'sk-test', multimodalEnabled: route === 'native' };
  const fast = { ...profile, id: 'eyes', name: 'Eyes', model: 'vision', multimodalEnabled: true };
  set({ settings: normalizeSettings({
    ...get().settings, modelProfiles: [profile, fast], primaryProfileId: profile.id,
    fastProfileId: fast.id, fastModelEnabled: route === 'offload',
  }) });
  const chat = vi.fn<AgentRuntimeHandle['chat']>(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  const image = { mediaType: 'image/png', data: 'YWJj', path: '.CodePapr/chat-images/a.png' };
  const command = '/goal compare the samples';
  const task = command + '\n\n--- sample.txt ---\nunmistakable attachment';
  await get().sendMessage(task, command, 'agent', [image], [{ name: 'sample.txt', size: 24 }]);
  expect(chat).toHaveBeenCalledTimes(2);
  const [first, second] = chat.mock.calls;
  expect(first[0].match(/unmistakable attachment/g)).toHaveLength(1);
  expect(first[0]).toContain('compare the samples');
  if (route === 'native') {
    expect(first[2]).toEqual([image]);
    expect(describeImagesWithFastModel).not.toHaveBeenCalled();
  } else {
    expect(first[2]).toBeUndefined();
    expect(describeImagesWithFastModel).toHaveBeenCalledOnce();
    expect(first[0]).toContain('blue control in screenshot');
    expect(second[0]).not.toContain('blue control in screenshot');
  }
  expect(second[2]).toBeUndefined();
  expect(second[0]).not.toContain('unmistakable attachment');
  const messages = get().sessionMessages.s;
  expect(messages.find((m) => m.id === first[3])?.promptContent).toBe(first[0]);
  const replies = messages.filter((m) => m.content.includes(response.content));
  expect(replies).toHaveLength(2);
  for (const reply of replies) expect(reply.content.split(response.content)).toHaveLength(2);
  expect(useGoalStore.getState().isGoalActive).toBe(false);
});

it('a worker failure inside the loop releases the agent instead of carrying over an incomplete log', async () => {
  const failed = createMockAgent({ chat: async () => { throw new Error('failed pass'); } });
  factory.mockReturnValueOnce(failed);
  expect(await get().sendMessage('/goal finish checks')).toBe(true);
  expect(get().messages.at(-1)?.content).toContain('failed pass');
  expect(get()._agent).toBeNull();
  await get().sendMessage('check the previous failure');
  expect(factory).toHaveBeenCalledTimes(2);
  expect(factory.mock.calls.at(-1)?.[3]).toContainEqual(expect.objectContaining({ role: 'user', content: '/goal finish checks' }));
});

function gateForCommand() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it('saves completed work and verification on quit and counts one round on final completion', async () => {
  const verifying = gateForCommand();
  const second = gateForCommand();
  const verifier = vi.mocked(runVerifierSubagent);
  verifier.mockImplementationOnce(async () => {
    await verifying.promise;
    return {
      tier: 'fast', verdict: { verdict: 'NOT_MET', progress: 0.2, evidence: 'check again' },
      cacheStats: { ...response.cacheStats, newInputTokens: 5 },
    };
  }).mockResolvedValueOnce({
    tier: 'fast', verdict: { verdict: 'SATISFIED', evidence: 'checked' },
    cacheStats: { ...response.cacheStats, newInputTokens: 8 },
  });
  const chat = vi.fn<AgentRuntimeHandle['chat']>().mockResolvedValueOnce(response).mockImplementationOnce(async () => {
    await second.promise;
    return response;
  });
  factory.mockReturnValue(createMockAgent({ chat }));
  const flushed = async (): Promise<ReturnType<typeof get>['conversationStats'] | undefined> => {
    await flushPendingConversationState();
    await waitForAllProjectStateSaves();
    const saves = rpc.mock.calls.filter(([cmd, args]) =>
      cmd === 'save_project_meta' && (args as { key: string }).key === 'session_conversation_stats');
    return JSON.parse((saves.at(-1)?.[1] as { value: string })?.value ?? '{}').s;
  };
  const sent = get().sendMessage('/goal check changes');
  let firstPass, firstCheck;
  try {
    await vi.waitFor(() => expect(verifier).toHaveBeenCalledOnce());
    firstPass = await flushed();
    verifying.resolve();
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2));
    firstCheck = await flushed();
  } finally {
    verifying.resolve();
    second.resolve();
    await sent;
  }
  expect(firstPass?.primary).toMatchObject({ calls: 1, rounds: 0, totalInput: 1 });
  expect(firstCheck?.fast).toMatchObject({ calls: 1, rounds: 0, totalInput: 5 });
  expect(get().conversationStats.primary).toMatchObject({ calls: 2, rounds: 1, totalInput: 2 });
  expect(get().conversationStats.fast).toMatchObject({ calls: 2, rounds: 0, totalInput: 13 });
});

it.each(['archive', 'delete', 'close'])('settles completed Goal work on %s during verification', async action => {
  rpc.mockImplementation(async command => {
    if (command === 'run_workspace_command') {
      if (action === 'archive') get().archiveSession('s');
      if (action === 'delete') get().deleteSession('s');
      if (action === 'close') get().closeWorkspace();
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (command === 'delete_session') return { restoreRevision: 'deleted' };
    return command === 'save_message_batch' ? { revision: 'saved' } : null;
  });
  await get().sendMessage('/goal exec:node fixture.js');
  await waitForAllProjectStateSaves();
  expect(rpc.mock.calls.filter(([name]) => name === 'run_workspace_command')).toHaveLength(1);
  expect(get().conversationStats.primary.calls).toBe(0);
  if (action === 'archive') {
    expect(get().sessionConversationStats.s.primary).toMatchObject({ calls: 1, totalInput: 1, totalOutput: 1, rounds: 0 });
  } else {
    expect(get().sessionConversationStats.s).toBeUndefined();
  }
});

it.each(['failure', 'cancel', 'archive'])('keeps earlier passes and settles the last measured request once on %s', async action => {
  const chat = vi.fn<AgentRuntimeHandle['chat']>()
    .mockResolvedValueOnce({ ...response, subagentCacheStatsByTier: { fast: { ...response.cacheStats, newInputTokens: 4 } } })
    .mockImplementationOnce(async (_prompt, stream) => {
      stream?.({ type: 'round-retry', reason: 'empty', attempt: 1,
        cumulativeCacheStats: { ...response.cacheStats, calls: 2, newInputTokens: 3, outputTokens: 2 } });
      if (action === 'cancel') get().cancelMessage();
      if (action === 'archive') get().archiveSession('s');
      throw new Error('second iteration did not finish');
    });
  factory.mockReturnValue(createMockAgent({ chat }));
  await get().sendMessage('/goal finish checks');
  await waitForAllProjectStateSaves();
  expect(chat).toHaveBeenCalledTimes(2);
  expect(get().sessionConversationStats.s).toMatchObject({
    primary: { calls: 3, totalInput: 4, totalOutput: 3 },
    fast: { calls: 1, totalInput: 4, totalOutput: 1 },
  });
});

it('keeps completed model requests if the Goal runner throws while finishing', async () => {
  const run = GoalRunner.prototype.run;
  const spy = vi.spyOn(GoalRunner.prototype, 'run').mockImplementationOnce(async function (this: GoalRunner) {
    await run.call(this);
    throw new Error('fixture finalization error');
  });
  try {
    await get().sendMessage('/goal finish checks');
    expect(get().messages.at(-1)?.content).toContain('fixture finalization error');
    expect(get().sessionConversationStats.s.primary).toMatchObject({ calls: 2, totalInput: 2, totalOutput: 2, rounds: 0 });
  } finally {
    spy.mockRestore();
  }
});

it('stop interrupts an in-flight acceptance command and skips subsequent clauses', async () => {
  const gate = gateForCommand();
  const start = gateForCommand();
  let token: string | undefined;
  rpc.mockImplementation(async (command, args) => {
    if (command === 'run_workspace_command') {
      token = (args as { cancelToken?: string }).cancelToken;
      start.resolve();
      await gate.promise;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    }
    if (command === 'cancel_running_command') gate.resolve();
    return command === 'save_message_batch' ? { revision: 'saved' } : null;
  });
  const sent = get().sendMessage('/goal exec:node test.js && exec:node later.js');
  try {
    await start.promise;
    get().cancelMessage();
    expect(token).toMatch(/^cmd_/);
    expect(rpc).toHaveBeenCalledWith('cancel_running_command', { token });
  } finally {
    gate.resolve();
    await sent;
  }
  expect(rpc.mock.calls.filter(([name]) => name === 'run_workspace_command')).toHaveLength(1);
  expect(useGoalStore.getState().isGoalActive).toBe(false);
  expect(get().isLoading).toBe(false);
});
