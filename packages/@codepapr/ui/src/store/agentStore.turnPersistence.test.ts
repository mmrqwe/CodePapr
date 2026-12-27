import { invoke } from '@tauri-apps/api/core';
import { emit, listen } from '@tauri-apps/api/event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { registerSettingsFlushListener } from '../utils/settingsFlush';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { normalizeSettings, useAgentStore, type UIMessage } from './agentStore';
import { createAgent } from './internals/agentFactory';
import { ProjectSaveBaseline } from './internals/projectSaveBaseline';
import { isTurnInFlight } from './internals/sendMessage';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}),
}));
vi.mock('./internals/agentFactory', async (original) => ({
  ...await original<typeof import('./internals/agentFactory')>(),
  createAgent: vi.fn(),
}));
vi.mock('./internals/memoryTurnPipeline', () => ({
  runPreCompactCurator: vi.fn(), scheduleDeliveryCuratorForTurn: vi.fn(),
}));
vi.mock('./internals/contextCheckpoint', () => ({ maybeGenerateContextCheckpoint: vi.fn(async () => null) }));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const factory = vi.mocked(createAgent);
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
    workspacePath, _saveBaseline: new ProjectSaveBaseline(),
    sessions: [{ id: 's', name: 's', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
    activeSessionId: 's',
    messages,
    sessionMessages: { s: messages },
  });
}


beforeEach(() => {
  vi.clearAllMocks();
  rpc.mockImplementation(async command => command === 'save_message_batch' ? { revision: 'saved' } : null);
  factory.mockReturnValue(createMockAgent({ chat: async () => response }));
  set({
    ...useAgentStore.getInitialState(),
    settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false, agentToolProfile: 'minimal' }),
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

function delayMirror() {
  const legacy = gate();
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'save_project_state') await legacy.pending;
    return fallback(cmd, args);
  });
  return legacy.release;
}

it('提交用户消息后可在兼容副本写入期间请求模型，后续保存仍保持先后顺序', async () => {
  enterWorkspace('/turn-start-mirror');
  const release = delayMirror();
  const chat = vi.fn(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  const sent = get().sendMessage('user turn');
  try {
    await vi.waitFor(() => expect(chat).toHaveBeenCalledOnce());
    expect(rpc).toHaveBeenCalledWith('save_project_state', expect.anything());
    expect(rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch')).toHaveLength(1);
  } finally {
    release();
    await sent;
    await waitForAllProjectStateSaves();
  }
  const batches = rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch');
  const last = batches.at(-1)?.[1] as { messagesJson: string };
  expect(JSON.parse(last.messagesJson).map((m: UIMessage) => m.content)).toEqual([
    '/turn-start-mirror', 'user turn', 'completed',
  ]);
});

it.each(['cancel', 'switch'])('keeps a pending compatibility write in its original workspace on %s', async action => {
  const path = '/cancel-mirror-' + action;
  enterWorkspace(path);
  const release = delayMirror();
  const model = gate();
  const started = vi.fn();
  factory.mockReturnValueOnce(createMockAgent({
    chat: async () => {
      started();
      await model.pending;
      return { ...response, content: 'obsolete response' };
    },
  }));
  const sent = get().sendMessage('cancel this');
  try {
    await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
    if (action === 'cancel') get().cancelMessage();
    else {
      get().closeWorkspace();
      enterWorkspace('/other');
    }
    model.release();
    await vi.waitFor(() => expect(isTurnInFlight()).toBe(false));
    expect(get().messages.map(m => m.content)).not.toContain('obsolete response');
    expect(rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch')).toHaveLength(1);
  } finally {
    model.release();
    release();
    await sent;
    await waitForAllProjectStateSaves();
  }
  const mirrors = rpc.mock.calls.filter(([cmd]) => cmd === 'save_project_state');
  expect(mirrors.length).toBeGreaterThan(0);
  for (const [,args] of mirrors) expect(args).toMatchObject({ workspacePath: path });
  if (action === 'switch') expect(get().messages.map(m => m.content)).toEqual(['/other']);
});

it('does not acknowledge native quit before both the delayed mirror and the queued reply are saved', async () => {
  enterWorkspace('/quit-during-mirror');
  registerSettingsFlushListener();
  const onFlush = vi.mocked(listen).mock.calls.find(([event]) => event === 'codepapr:flush-settings')![1];
  const release = delayMirror();
  const sent = get().sendMessage('save before closing');
  try {
    await vi.waitFor(() => expect(isTurnInFlight()).toBe(false));
    expect(await sent).toBe(true);
    onFlush({ event: 'codepapr:flush-settings', payload: 42, id: 1 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(emit).not.toHaveBeenCalledWith('codepapr:flush-complete', expect.anything());
  } finally {
    release();
    await sent;
  }
  await vi.waitFor(() => expect(emit).toHaveBeenCalledWith('codepapr:flush-complete',
    expect.objectContaining({ request: 42, ok: true })));
  expect(rpc).toHaveBeenCalledWith('save_project_state', expect.objectContaining({
    workspacePath: '/quit-during-mirror', stateJson: expect.stringContaining('completed'),
  }));
});

it('queues the next user turn behind the first mirror and reply', async () => {
  enterWorkspace('/two-turns');
  const release = delayMirror();
  const chat = vi.fn(async () => response);
  factory.mockReturnValue(createMockAgent({ chat }));
  const first = get().sendMessage('turn one');
  let second: Promise<boolean> | undefined;
  try {
    await vi.waitFor(() => expect(isTurnInFlight()).toBe(false));
    expect(await first).toBe(true);
    second = get().sendMessage('turn two');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chat).toHaveBeenCalledOnce();
    expect(rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch')).toHaveLength(1);
  } finally {
    release();
    await first;
    await second;
    await waitForAllProjectStateSaves();
  }
  expect(chat).toHaveBeenCalledTimes(2);
  const batches = rpc.mock.calls.filter(([cmd]) => cmd === 'save_message_batch');
  const last = batches.at(-1)?.[1] as { messagesJson: string };
  expect(JSON.parse(last.messagesJson).map((m: UIMessage) => m.content)).toEqual([
    '/two-turns', 'turn one', 'completed', 'turn two', 'completed',
  ]);
});
