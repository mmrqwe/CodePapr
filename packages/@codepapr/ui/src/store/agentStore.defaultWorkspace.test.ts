import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadAgentDefinitions, loadProjectRulesSection } from '../utils/projectConfigLoader';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { createMockAgent } from './__test-utils__/createMockAgent';
import { normalizeSettings, useAgentStore } from './agentStore';
import { createAgent } from './internals/agentFactory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../utils/projectConfigLoader', async original => ({
  ...await original<typeof import('../utils/projectConfigLoader')>(),
  loadProjectRulesSection: vi.fn(async () => ''),
  loadAgentDefinitions: vi.fn(async () => []),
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
const rpc = vi.mocked(invoke);
const chat = vi.fn(async () => ({
  role: 'assistant' as const, content: 'fixture reply',
  cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
}));
const old = { id: 'old', name: 'Old task', model: 'fixture', provider: 'openai' as const, createdAt: 1, updatedAt: 2 };
const draft = (text: string) => ({ mode: 'agent' as const, draft: text, images: [], files: [] });
let wait: Promise<void>;

beforeEach(() => {
  vi.clearAllMocks();
  wait = Promise.resolve();
  rpc.mockImplementation(async command => {
    if (command === 'ensure_default_project') return { path: '/fixture/default' };
    if (command === 'load_sessions') { await wait; return { sessionsJson: JSON.stringify([old]) }; }
    if (command === 'load_all_project_meta') return { metaJson: JSON.stringify({ active_session_id: JSON.stringify(old.id) }) };
    if (command === 'load_session_messages') return {
      messagesJson: JSON.stringify([{ id: 'earlier', role: 'user', content: 'unrelated turn', timestamp: 1 }]),
      revision: 'original',
    };
    if (command === 'aggregate_session_runtime') return { runtimeJson: '{}' };
    if (command === 'save_message_batch') return { revision: 'saved' };
    if (command === 'list_workspace_files') return { entries: [] };
    return null;
  });
  vi.mocked(createAgent).mockReturnValue(createMockAgent({ chat }));
  useAgentStore.setState({
    ...useAgentStore.getInitialState(), settingsLoaded: true, _settingsPersistable: true,
    settings: normalizeSettings({ apiMode: 'local', model: 'fixture', fastModelEnabled: false, agentToolProfile: 'minimal' }),
  });
});

afterEach(async () => {
  get().closeWorkspace();
  await waitForAllProjectStateSaves();
});

it.each([false, true])('waits for the initial checkpoint index before the first turn, cancel=%s', async cancel => {
  let finish!: (records: unknown[]) => void;
  const records = new Promise<unknown[]>(resolve => { finish = resolve; });
  const fallback = rpc.getMockImplementation()!;
  rpc.mockImplementation(async (command, args) => {
    if (command === 'snapshot_ensure') return { ready: true };
    if (command === 'load_checkpoint_records') return records;
    if (command === 'snapshot_create') return { sha: 'before-change', fileCount: 2 };
    if (command === 'snapshot_list') throw new Error('log unavailable');
    return fallback(command, args);
  });
  const sending = get().sendMessage('first instruction');
  try {
    await vi.waitFor(() => {
      expect(rpc).toHaveBeenCalledWith('load_checkpoint_records', expect.anything());
      expect(get().messages[0]?.content).toBe('first instruction');
    });
    expect(get()._gitReady).toBe(false);
    expect(rpc).not.toHaveBeenCalledWith('snapshot_create', expect.anything());
    expect(chat).not.toHaveBeenCalled();
    if (cancel) {
      get().cancelMessage();
      await vi.waitFor(() => expect(get().isLoading).toBe(false));
    }
  } finally {
    finish([{ sessionId: old.id, messageId: 'earlier', sha: 'previous', label: 'checkpoint #8' }]);
    await sending;
  }
  await vi.waitFor(() => expect(get()._gitReady).toBe(true));
  expect(get()._messageCheckpoints.earlier).toEqual({ sessionId: old.id, sha: 'previous' });
  if (cancel) {
    expect(chat).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalledWith('snapshot_create', expect.anything());
  } else {
    expect(chat).toHaveBeenCalledOnce();
    expect(get()._messageCheckpoints[get().messages[0].id]?.sha).toBe('before-change');
    expect(get()._checkpointSeq).toBe(9);
  }
});

it('does not continue the default project’s last conversation when sending from an empty composer', async () => {
  expect(await get().sendMessage('first instruction')).toBe(true);
  expect(get().workspacePath).toBe('/fixture/default');
  expect(get().activeSessionId).not.toBe(old.id);
  expect(get().messages.filter(entry => entry.role === 'user').map(entry => entry.content)).toEqual(['first instruction']);
  expect(get().sessions.map(s => s.id)).toContain(old.id);
  expect(rpc.mock.calls.map(([command]) => command)).not.toContain('load_session_messages');
  get().selectSession(old.id);
  await vi.waitFor(() => expect(get().messages.map(entry => entry.content)).toEqual(['unrelated turn']));
});

it('still restores the last selected conversation at startup without a pending message', async () => {
  rpc.mockResolvedValueOnce({ settingsJson: null });
  await get().loadSettings();
  expect(get().workspacePath).toBe('/fixture/default');
  expect(get().activeSessionId).toBe(old.id);
  expect(get().messages.map(entry => entry.content)).toEqual(['unrelated turn']);
  expect(chat).not.toHaveBeenCalled();
});

it('never merges two unrelated conversations that happen to use the same id', async () => {
  useAgentStore.setState({
    sessions: [old], activeSessionId: old.id,
    sessionMessages: { [old.id]: [] }, _sessionInputState: { [old.id]: draft('keep this input') },
  });
  expect(await get().sendMessage('fresh instruction')).toBe(false);
  expect(get().workspacePath).toBe('');
  expect(get()._sessionInputState[old.id]?.draft).toBe('keep this input');
  expect(rpc.mock.calls.map(([command]) => command)).not.toContain('save_message_batch');
  expect(chat).not.toHaveBeenCalled();
});

it('retains the submitting session and other unsent input when creating the default workspace', async () => {
  get().newSession();
  const first = get().activeSessionId!;
  get().setSessionInputState(first, draft('shelved'));
  get().newSession();
  const sending = get().activeSessionId!;
  let finish!: () => void;
  wait = new Promise<void>(done => { finish = done; });
  const sent = get().sendMessage('first instruction');
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_sessions', { workspacePath: '/fixture/default' }));
  get().setSessionInputState(sending, draft('follow-up'));
  finish();
  expect(await sent).toBe(true);
  expect(get().activeSessionId).toBe(sending);
  expect(get()._sessionInputState[first]?.draft).toBe('shelved');
  expect(get()._sessionInputState[sending]?.draft).toBe('follow-up');
  expect(get().messages.map(message => message.content)).not.toContain('unrelated turn');
  await waitForAllProjectStateSaves();
  expect(rpc).not.toHaveBeenCalledWith('save_message_batch', expect.objectContaining({
    sessionId: old.id, messagesJson: expect.stringContaining('first instruction'),
  }));
  get().closeWorkspace();
  expect(get()._scratchOrigin).toBeNull();
  expect(get()._sessionInputState).toEqual({});
});

it('does not submit to another scratch session selected before history is ready', async () => {
  get().newSession();
  let finish!: () => void;
  wait = new Promise<void>(done => { finish = done; });
  const sent = get().sendMessage('first instruction');
  await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('load_sessions', { workspacePath: '/fixture/default' }));
  get().newSession();
  const selected = get().activeSessionId;
  finish();
  expect(await sent).toBe(false);
  expect(get().activeSessionId).toBe(selected);
  expect(chat).not.toHaveBeenCalled();
});

async function openWhileReadingRules() {
  let finish!: (rules: string) => void;
  vi.mocked(loadProjectRulesSection).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  vi.mocked(loadAgentDefinitions).mockResolvedValueOnce([
    { name: 'fixture-reviewer', description: 'review', mode: 'all', prompt: 'fixture' },
  ]);
  const opening = get().openWorkspace('/fixture/slow');
  await vi.waitFor(() => expect(loadProjectRulesSection).toHaveBeenCalledOnce());
  get().newSession();
  return () => { finish('rules loaded after history'); return opening; };
}

it('sends the first message after project history opens with the new rules and custom @agent', async () => {
  const loaded = await openWhileReadingRules();
  const message = '@fixture-reviewer inspect this';
  const sending = get().sendMessage(message, message);
  try {
    expect(get().isLoading).toBe(true);
    expect(get().messages[0]?.content).toBe(message);
  } finally {
    await loaded();
    await sending;
  }
  expect(vi.mocked(createAgent).mock.calls[0]?.[5]).toMatchObject({ rulesSection: 'rules loaded after history' });
  const [prompt] = chat.mock.calls[0] as unknown[];
  expect(prompt).toContain('fixture-reviewer');
  expect(prompt).not.toContain('@fixture-reviewer inspect this');
});

it('stops a message waiting for project configuration, even if the read does not return', async () => {
  const loaded = await openWhileReadingRules();
  const sending = get().sendMessage('stop before dispatch');
  try {
    get().cancelMessage();
    await vi.waitFor(() => expect(get().isLoading).toBe(false));
  } finally {
    await loaded();
    await sending;
  }
  expect(createAgent).not.toHaveBeenCalled();
  expect(chat).not.toHaveBeenCalled();
});

it('uses the newest project rules even if the original read is still pending', async () => {
  const loaded = await openWhileReadingRules();
  const sending = get().sendMessage('first');
  try {
    vi.mocked(loadProjectRulesSection).mockResolvedValueOnce('latest rules');
    await get()._loadProjectConfig('/fixture/slow');
    await vi.waitFor(() => expect(chat).toHaveBeenCalledOnce());
  } finally {
    await loaded();
    await sending;
  }
  expect(vi.mocked(createAgent).mock.calls[0]?.[5]?.rulesSection).toBe('latest rules');
  expect(get()._projectRulesSection).toBe('latest rules');
});

it('does not reuse stale worker settings when a save lands before the first worker exists', async () => {
  const loaded = await openWhileReadingRules();
  const sending = get().sendMessage('first');
  get().setSettings({ toolIpcTimeoutMs: 123_456 });
  await loaded();
  await sending;
  expect(await get().sendMessage('second')).toBe(true);
  expect(vi.mocked(createAgent).mock.calls.at(-1)?.[0].toolIpcTimeoutMs).toBe(123_456);
});

it.each(['rules', 'skill'] as const)('applies %s changes to the next turn without destroying the active one', async change => {
  await get().openWorkspace('/fixture/active');
  get().newSession();
  const destroy = vi.fn();
  let finish!: () => void;
  const reply = new Promise<void>(resolve => { finish = resolve; });
  const active = vi.fn(async () => { await reply; return chat(); });
  const agent = createMockAgent({ destroy, chat: active });
  vi.mocked(createAgent).mockReturnValueOnce(agent);
  const sending = get().sendMessage('first');
  try {
    await vi.waitFor(() => expect(active).toHaveBeenCalledOnce());
    if (change === 'rules') {
      vi.mocked(loadProjectRulesSection).mockResolvedValueOnce('updated rules');
      await get()._loadProjectConfig('/fixture/active');
    } else {
      get().setSkillEnabledState('fixture', false);
    }
    expect(destroy).not.toHaveBeenCalled();
    expect(get()._agent).toBe(agent);
  } finally {
    finish();
    await sending;
  }
  expect(await get().sendMessage('second')).toBe(true);
  expect(destroy).toHaveBeenCalledOnce();
  expect(createAgent).toHaveBeenCalledTimes(2);
  if (change === 'rules') expect(vi.mocked(createAgent).mock.calls[1]?.[5]?.rulesSection).toBe('updated rules');
});
