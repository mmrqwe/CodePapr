import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { waitForAllProjectStateSaves } from '../utils/projectStorage';
import { toast } from './toastStore';
import { useAgentStore, type UIMessage } from './agentStore';
import { SESSION_MESSAGE_CACHE_LIMIT } from './internals/defaults';
import { saveCurrentProjectState } from './internals/projectSnapshot';
import { ProjectSaveBaseline } from './internals/projectSaveBaseline';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./internals/contextSurfaceStore', async (original) => ({
  ...await original<typeof import('./internals/contextSurfaceStore')>(),
  maintainContextSurface: vi.fn(),
}));

const get = useAgentStore.getState;
const set = useAgentStore.setState;
const rpc = vi.mocked(invoke);
const messages: UIMessage[] = [{ id: 'first', content: 'My latest work', role: 'user', timestamp: 1 }];
const delivery = { revision: 'saved' };
const session = { id: 'first', name: 'Review', model: 'm', provider: 'deepseek' as const, createdAt: 1, updatedAt: 1 };

beforeEach(() => {
  rpc.mockReset().mockResolvedValue(delivery);
  vi.spyOn(toast, 'error').mockReturnValue('error');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  set({
    ...useAgentStore.getInitialState(), _saveBaseline: new ProjectSaveBaseline(),
    workspacePath: '/write-test', activeSessionId: session.id, sessions: [session],
    messages, sessionMessages: { first: messages }, _sessionLru: ['first'],
  });
});

afterEach(async () => {
  await waitForAllProjectStateSaves();
  vi.restoreAllMocks();
});

const rotate = () => {
  for (let i = 0; i < SESSION_MESSAGE_CACHE_LIMIT; i++) get().newSession();
};

it('keeps a failed history through cache pressure and reports the same conflict only once', async () => {
  let fail = true;
  rpc.mockImplementation(async (cmd, args) => {
    if (fail && cmd === 'save_message_batch' && (args as { sessionId: string }).sessionId === 'first') {
      throw new Error('session-history-conflict');
    }
    return delivery;
  });
  await saveCurrentProjectState(get());
  rotate();
  await waitForAllProjectStateSaves();
  expect(get().sessionMessages.first).toBe(messages);
  get().selectSession('first');
  await waitForAllProjectStateSaves();
  expect(get().messages).toBe(messages);
  expect(toast.error).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls.some(([cmd]) => cmd === 'load_session_messages')).toBe(false);

  fail = false;
  await saveCurrentProjectState(get());
  rotate();
  await waitForAllProjectStateSaves();
  expect(get().sessionMessages.first).toBeUndefined();
  expect(Object.keys(get().sessionMessages)).toHaveLength(SESSION_MESSAGE_CACHE_LIMIT);
});

it('does not let acknowledgement of an older save release a newer pending version', async () => {
  let finishFirst!: (value: typeof delivery) => void;
  let finishSecond!: (value: typeof delivery) => void;
  const first = new Promise<typeof delivery>((resolve) => { finishFirst = resolve; });
  const second = new Promise<typeof delivery>((resolve) => { finishSecond = resolve; });
  let count = 0;
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd !== 'save_message_batch' || (args as { sessionId: string }).sessionId !== 'first') return delivery;
    return ++count === 1 ? first : second;
  });
  const saving = saveCurrentProjectState(get());
  const latest = [...messages, { ...messages[0], id: 'newer', content: 'Another edit' }];
  set({ messages: latest, sessionMessages: { first: latest } });
  const next = saveCurrentProjectState(get());
  finishFirst(delivery);
  await saving;
  rotate();
  const resident = get().sessionMessages.first;
  finishSecond({ revision: 'latest' });
  await next;
  await waitForAllProjectStateSaves();
  expect(resident).toBe(latest);
  expect(Object.keys(get().sessionMessages)).toHaveLength(SESSION_MESSAGE_CACHE_LIMIT);
});

it('never evicts the only copy of an in-memory session before a project is selected', () => {
  set({ workspacePath: '' });
  rotate();
  get().selectSession('first');
  expect(get().messages).toBe(messages);
  expect(rpc.mock.calls.some(([cmd]) => cmd === 'load_session_messages')).toBe(false);
});

it('cancels archiving if the preceding history write failed', async () => {
  rpc.mockImplementation(async (cmd) => {
    if (cmd === 'save_message_batch') throw new Error('busy');
    return delivery;
  });
  void saveCurrentProjectState(get());
  get().archiveSession('first');
  await waitForAllProjectStateSaves();
  expect(get().sessions).toContainEqual(expect.objectContaining({ ...session, archivedAt: null }));
  expect(get().sessionMessages.first).toEqual(messages);
  expect(get().archivedSessions).toHaveLength(0);
  expect(rpc.mock.calls.some(([cmd]) => cmd === 'archive_session')).toBe(false);
});
