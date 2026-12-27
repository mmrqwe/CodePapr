import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { AgentState } from './types';
import { ProjectSaveBaseline } from './projectSaveBaseline';

vi.mock('../../utils/projectStorage', () => ({
  saveProjectStateDirect: vi.fn(async () => undefined),
  saveSession: vi.fn(async () => undefined),
  saveMessageBatch: vi.fn(async () => ({ revision: 'history-revision', changed: true })),
  captureMessageBatchBaseline: vi.fn(() => ({})),
  deleteSessionById: vi.fn(async () => undefined),
  saveProjectMeta: vi.fn(async () => undefined),
  loadSessions: vi.fn(async () => []),
  enqueueProjectStateSave: (_path: string, fn: () => Promise<void>) => fn(),
}));
vi.mock('../toastStore', () => ({
  toast: { error: vi.fn() },
}));
vi.mock('./contextSurfaceStore', () => ({
  maintainContextSurface: vi.fn(async () => undefined),
}));
vi.mock('../../agent/compactionHandler', () => ({
}));

import { saveCurrentProjectState } from './projectSnapshot';
import { deleteSessionById, loadSessions, saveMessageBatch, saveProjectStateDirect, saveSession } from '../../utils/projectStorage';
import { toast } from '../toastStore';
import { maintainContextSurface } from './contextSurfaceStore';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const state = {
  workspacePath: '/ws',
  sessions: [{ id: 's1', name: 'n', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 }],
  activeSessionId: 's1',
  sessionMessages: { s1: [] },
  _saveBaseline: new ProjectSaveBaseline(),
  _pendingRestoreUndos: [],
  skillEnabledById: {},
  sessionConversationStats: {},
  projectDiagnosticsReport: null,
  settings: {},
} as unknown as AgentState;

describe('saveCurrentProjectState 兼容快照', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('一个会话活跃、500 个未加载时，不逐条回写未变的会话元数据', async () => {
    const sessions = [state.sessions[0], ...Array.from({ length: 500 }, (_, i) => ({
      ...state.sessions[0], id: `cold-${i}`,
    }))];
    vi.mocked(saveMessageBatch).mockResolvedValueOnce({ revision: 'same', changed: false });
    await saveCurrentProjectState({ ...state, sessions });
    expect(saveMessageBatch).toHaveBeenCalledTimes(1);
    expect(saveSession).toHaveBeenCalledTimes(0);
  });

  it('兼容快照写入失败时显示真实错误，新格式路径照常落盘', async () => {
    vi.mocked(saveProjectStateDirect).mockRejectedValueOnce(new Error('disk full'));
    await saveCurrentProjectState(state);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('disk full'), expect.anything());
    expect(saveMessageBatch).toHaveBeenCalledTimes(1);
  });

  it('只在兼容副本去掉相同的工具正文，保留截断后的上下文及完整主表', async () => {
    const tool = { name: 'webfetch', arguments: {}, status: 'success' as const, output: '完整网页' };
    const message = {
      id: 'm', role: 'assistant' as const, content: '', timestamp: 1,
      toolInvocations: [
        { ...tool, id: 'a', contextContent: '完整网页' },
        { ...tool, id: 'b', contextContent: '截断' },
      ],
    };
    await saveCurrentProjectState({ ...state, sessionMessages: { s1: [message] } });
    const snapshot = vi.mocked(saveProjectStateDirect).mock.calls[0]![1];
    const saved = snapshot.sessionMessages.s1![0] as typeof message;
    expect(saved.toolInvocations[0]).not.toHaveProperty('contextContent');
    expect(saved.toolInvocations[0]?.output).toBe('完整网页');
    expect(saved.toolInvocations[1]?.contextContent).toBe('截断');
    expect(message.toolInvocations[0]?.contextContent).toBe('完整网页');
    expect(vi.mocked(saveMessageBatch).mock.calls[0]![2]).toMatchObject([message]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});

it('preserves a CLI session created after the desktop snapshot when purging cleared history', async () => {
  vi.clearAllMocks();
  const cliSession = { id: 'cli-new', name: 'CLI session', provider: 'openai', model: 'm', createdAt: 2 };
  vi.mocked(loadSessions).mockResolvedValueOnce([...state.sessions, cliSession]);
  vi.mocked(saveProjectStateDirect).mockResolvedValueOnce(undefined);

  saveCurrentProjectState(state, { purgeDeletedContent: true });
  await flush();

  expect(saveProjectStateDirect).toHaveBeenCalledWith('/ws', expect.any(Object), { purgeDeletedContent: true });
  expect(saveMessageBatch).toHaveBeenCalledWith('/ws', state.sessions[0], [], expect.any(Object), undefined, []);
  expect(deleteSessionById).not.toHaveBeenCalledWith('/ws', cliSession.id);
});

it('keeps the context surface untouched when the message batch is skipped or fails', async () => {
  vi.clearAllMocks();
  vi.mocked(saveProjectStateDirect).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
  vi.mocked(saveMessageBatch).mockResolvedValueOnce({ revision: 'history-revision', changed: false })
    .mockRejectedValueOnce(new Error('session-history-conflict'));

  expect(await saveCurrentProjectState(state, { acknowledgeSessionId: 's1' })).toBe('history-revision');
  expect(await saveCurrentProjectState(state, { acknowledgeSessionId: 's1' })).toBeUndefined();

  expect(saveMessageBatch).toHaveBeenCalledTimes(2);
  expect(maintainContextSurface).not.toHaveBeenCalled();
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('另一进程已更新'));
});

it('updates context only with the revision acknowledged for the saved messages', async () => {
  vi.clearAllMocks();
  vi.mocked(saveProjectStateDirect).mockResolvedValueOnce(undefined);
  vi.mocked(saveMessageBatch).mockResolvedValueOnce({ revision: 'checkpoint-revision', changed: true });

  expect(await saveCurrentProjectState(state, { acknowledgeSessionId: 's1' })).toBe('checkpoint-revision');
  expect(maintainContextSurface).toHaveBeenCalledExactlyOnceWith('/ws', 's1', [], 'checkpoint-revision');
});
