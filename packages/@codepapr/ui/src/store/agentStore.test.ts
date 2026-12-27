import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IChatStreamEvent, IContextSnapshot, IMessage } from '@codepapr/types';
import type { ProjectStateSnapshot, ProjectSessionMeta, ProjectMessage } from '../utils/projectStorage';
import type { Settings, UIMessage } from './agentStore';
import { createMockAgent } from './__test-utils__/createMockAgent';
import * as mcpTools from '../tools/mcpTools';
import { toast } from './toastStore';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (command: string, _args?: Record<string, unknown>): Promise<unknown> => {
    if (command === 'list_workspace_files') {
      return {
        root: '',
        entries: [],
        truncated: false,
      };
    }

    if (command === 'note_recent_workspace') {
      return { settingsJson: null, dbPath: '' };
    }

    throw new Error(`Unexpected invoke call: ${command}`);
  }),
}));

const { loadProjectStateMock, saveProjectStateMock, saveProjectStateWithPurgeMock, saveProjectStateDirectMock, loadSessionsMock, loadSessionMessagesMock, loadAllProjectMetaMock, saveSessionMock, saveMessageBatchMock, deleteSessionByIdMock, archiveSessionByIdMock, restoreSessionByIdMock, loadArchivedSessionsMock, saveProjectMetaMock, enqueueProjectStateSaveMock, aggregateSessionRuntimeInDbMock, waitForPendingProjectStateSaveMock } = vi.hoisted(() => ({
  loadProjectStateMock: vi.fn(async (): Promise<ProjectStateSnapshot> => ({
    version: 1,
    sessions: [],
    activeSessionId: null,
    sessionMessages: {},
    conversationStats: {
      primary: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
      fast: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
      mentor: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
    },
    sessionConversationStats: {},
    projectDiagnosticsReport: null,
    updatedAt: Date.now(),
  })),
  saveProjectStateMock: vi.fn(async () => undefined),
  saveProjectStateWithPurgeMock: vi.fn(async () => undefined),
  saveProjectStateDirectMock: vi.fn(async () => undefined),
  loadSessionsMock: vi.fn(async (): Promise<ProjectSessionMeta[]> => []),
  loadSessionMessagesMock: vi.fn(
    async (_workspacePath: string, _sessionId: string): Promise<{ messages: ProjectMessage[]; revision: string }> =>
      ({ messages: [], revision: 'history-revision' })
  ),
  loadAllProjectMetaMock: vi.fn(async () => ({})),
  saveSessionMock: vi.fn(async () => undefined),
  saveMessageBatchMock: vi.fn(async (..._args: unknown[]) => ({ revision: 'history-revision', changed: true })),
  deleteSessionByIdMock: vi.fn(async () => ''),
  archiveSessionByIdMock: vi.fn(async () => undefined),
  restoreSessionByIdMock: vi.fn(async () => undefined),
  loadArchivedSessionsMock: vi.fn(async (): Promise<ProjectSessionMeta[]> => []),
  saveProjectMetaMock: vi.fn(async (_path: string, _key: string, _value: unknown): Promise<void> => undefined),
  enqueueProjectStateSaveMock: vi.fn(async (_path: string, writer: () => Promise<unknown>) => writer()),
  aggregateSessionRuntimeInDbMock: vi.fn(async (): Promise<Record<string, number>> => ({})),
  waitForPendingProjectStateSaveMock: vi.fn(async () => undefined),
}));

function sessionHistory(messages: ProjectMessage[] = []) {
  return { messages, revision: 'history-revision' };
}

const { loadAppSettingsMock, saveAppSettingsMock, queueAppSettingsSaveMock } = vi.hoisted(() => ({
  loadAppSettingsMock: vi.fn(async (): Promise<Partial<Settings> | null> => null),
  saveAppSettingsMock: vi.fn(async (_settings?: unknown) => undefined),
  queueAppSettingsSaveMock: vi.fn(async (settings: unknown) => {
    await saveAppSettingsMock(settings);
  }),
}));

const { maybeGenerateContextCheckpointMock } = vi.hoisted(() => ({
  // 默认返回 null（与真实实现在小消息集下的行为一致）；/compact 等测试
  // 单独 mockResolvedValueOnce 注入 checkpoint。
  maybeGenerateContextCheckpointMock: vi.fn(async (): Promise<unknown> => null),
}));

const { createAgentMock, createMainThreadAgentMock, actualCreateAgentRef } = vi.hoisted(() => ({
  createAgentMock: vi.fn(),
  createMainThreadAgentMock: vi.fn(),
  actualCreateAgentRef: {
    current: null as null | {
      createAgent: (...args: never[]) => unknown;
      createMainThreadAgent: (...args: never[]) => unknown;
    },
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

vi.mock('../utils/projectStorage', () => ({
  createEmptyProjectState: () => ({
    version: 1,
    sessions: [],
    activeSessionId: null,
    sessionMessages: {},
    conversationStats: {
      primary: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
      fast: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
      mentor: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
    },
    sessionConversationStats: {},
    projectDiagnosticsReport: null,
    updatedAt: Date.now(),
  }),
  loadProjectState: loadProjectStateMock,
  saveProjectState: saveProjectStateMock,
  saveProjectStateWithPurge: saveProjectStateWithPurgeMock,
  saveProjectStateDirect: saveProjectStateDirectMock,
  loadSessions: loadSessionsMock,
  loadSessionMessages: loadSessionMessagesMock,
  loadAllProjectMeta: loadAllProjectMetaMock,
  saveSession: saveSessionMock,
  saveMessageBatch: saveMessageBatchMock,
  captureMessageBatchBaseline: vi.fn(() => ({})),
  rememberLoadedMessageBatch: vi.fn(),
  deleteSessionById: deleteSessionByIdMock,
  archiveSessionById: archiveSessionByIdMock,
  restoreSessionById: restoreSessionByIdMock,
  loadArchivedSessions: loadArchivedSessionsMock,
  saveProjectMeta: saveProjectMetaMock,
  enqueueProjectStateSave: enqueueProjectStateSaveMock,
  aggregateSessionRuntimeInDb: aggregateSessionRuntimeInDbMock,
  waitForPendingProjectStateSave: waitForPendingProjectStateSaveMock,
  ingestLegacyMemoryMd: async () => ({ ingested: 0, deletedFile: false }),
  loadMemoryEntries: async () => [],
  syncUserZoneToLedger: async (workspacePath: string) => {
    await invokeMock('sync_user_zone_to_ledger', { workspacePath });
  },
  searchMemoryForRecall: async (workspacePath: string, query: unknown) =>
    invokeMock('search_memory_for_recall', {
      workspacePath,
      queryJson: JSON.stringify(query),
    }),
  saveMemoryRecall: async (workspacePath: string, recall: unknown) =>
    invokeMock('save_memory_recall', {
      workspacePath,
      recallJson: JSON.stringify(recall),
    }),
  archiveMemoryRecall: async (workspacePath: string, recallId: string) =>
    invokeMock('archive_memory_recall', { workspacePath, recallId }),
  loadContextSurface: async () => null,
  commitContextCompaction: async (_workspacePath: string, request: { id: string; targetGeneration: number }) => ({
    compactionId: request.id,
    generation: request.targetGeneration,
  }),
  markContextCompactionFailed: async () => undefined,
  saveContextSurface: async () => undefined,
  discardContextSurfacesFromGeneration: async () => undefined,
}));

vi.mock('../utils/appSettingsStorage', () => ({
  loadAppSettings: loadAppSettingsMock,
  saveAppSettings: saveAppSettingsMock,
  queueAppSettingsSave: queueAppSettingsSaveMock,
}));

vi.mock('./internals/contextCheckpoint', () => ({
  maybeGenerateContextCheckpoint: maybeGenerateContextCheckpointMock,
}));


// createAgent/createMainThreadAgent are spied so crash-recovery tests can
// inject mock agents for rebuilt instances; defaults delegate to the real
// factory.
vi.mock('./internals/agentFactory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./internals/agentFactory')>();
  actualCreateAgentRef.current = {
    createAgent: actual.createAgent as (...args: never[]) => unknown,
    createMainThreadAgent: actual.createMainThreadAgent as (...args: never[]) => unknown,
  };
  createAgentMock.mockImplementation((...args: never[]) =>
    actualCreateAgentRef.current!.createAgent(...args)
  );
  createMainThreadAgentMock.mockImplementation((...args: never[]) =>
    actualCreateAgentRef.current!.createMainThreadAgent(...args)
  );
  return {
    ...actual,
    createAgent: createAgentMock,
    createMainThreadAgent: createMainThreadAgentMock,
  };
});

import { getSettingsError, normalizeSettings, useAgentStore } from './agentStore';
import { useGoalStore } from './goalStore';
import { parseGoalCondition, ToolRegistry } from '@codepapr/core';
import { isTodoCreationWindowOpen, openTodoCreationWindow, resetTodoListContext } from '../tools/todoListRegistry';
import { registerTodoListTools } from '../tools/todoListTool';
import { shouldDeferIdleWatchdog } from './internals/sendMessage';
import { cancelExternalAccessRequests, usePermissionStore } from './permissionStore';
import { useMcpConfirmStore } from './mcpConfirmStore';
import { usePreviewStore } from './previewStore';
import { useBrowserViewStore } from './browserViewStore';
import { useCharactersStore } from './charactersStore';
import { buildEffectiveContextMessages } from '../utils/contextCompaction';
import { createEmptyCharacter } from '../utils/characterTypes';
import { MAX_QUEUED_TURNS } from './internals/types';
import { AgentDestroyedError, WorkerCrashError } from '../agent/WorkerBackedAgent';
import { SESSION_MESSAGE_CACHE_LIMIT } from './internals/defaults';

async function waitForMacrotask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForCondition(
  predicate: () => boolean,
  maxPasses: number = 6
): Promise<void> {
  for (let pass = 0; pass < maxPasses; pass += 1) {
    if (predicate()) {
      return;
    }

    await waitForMacrotask();
    await Promise.resolve();
  }
}

function createEmptyConversation() {
  return {
    primary: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
    fast: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
    mentor: { totalCacheRead: 0, totalCacheCreation: 0, totalInput: 0, totalOutput: 0, promptCacheHitTokens: 0, promptCacheMissTokens: 0, calls: 0, rounds: 0 },
  };
}

describe('useAgentStore.sendMessage', () => {
  it('normalizes max tool rounds and keeps the default at 500', () => {
    expect(normalizeSettings({}).maxToolRounds).toBe(500);
    expect(normalizeSettings({ maxToolRounds: 12.9 }).maxToolRounds).toBe(12);
    expect(normalizeSettings({ maxToolRounds: 0 }).maxToolRounds).toBe(1);
  });

  it('renders and persists todo updates from the desktop tool after creation closes', async () => {
    const { activeSessionId, workspacePath } = useAgentStore.getState();
    const sessionId = activeSessionId!;
    const registry = new ToolRegistry();
    resetTodoListContext(sessionId);
    registerTodoListTools(registry, sessionId);
    saveProjectMetaMock.mockClear();

    vi.useFakeTimers();
    try {
      openTodoCreationWindow(sessionId, '地图编辑');
      await registry.execute('todo', {
        tasks: [
          { id: 'inspect-project', title: '梳理项目结构', description: '检查 Godot 项目', status: 'running' },
          { id: 'verify', title: '验证修改', description: '编译项目并检查鼠标交互' },
        ],
        updates: [],
      });
      expect(isTodoCreationWindowOpen(sessionId)).toBe(false);
      await expect(registry.execute('todo', {
        goal: '',
        tasks: [],
        updates: [{ id: 'inspect-project', status: 'completed', summary: '项目结构已核对' }],
      })).resolves.not.toHaveProperty('notice');

      const checklist = useAgentStore.getState()._taskChecklists[sessionId];
      expect(checklist?.items.map((item) => item.status)).toEqual(['completed', 'pending']);
      expect(checklist?.currentTaskId).toBe('verify');
      await vi.advanceTimersByTimeAsync(800);
      expect(saveProjectMetaMock).toHaveBeenCalledWith(workspacePath, 'session_todo_lists', expect.objectContaining({
        [sessionId]: expect.objectContaining({
          currentTaskId: 'verify',
          tasks: [
            expect.objectContaining({ id: 'inspect-project', status: 'completed' }),
            expect.objectContaining({ id: 'verify', status: 'pending' }),
          ],
        }),
      }));
    } finally {
      await vi.advanceTimersByTimeAsync(800);
      vi.useRealTimers();
      resetTodoListContext(sessionId);
    }
  });

  function createAgentResponse(
    content: string,
    overrides: Partial<{ reasoningContent: string }> = {}
  ) {
    return {
      role: 'assistant' as const,
      content,
      ...overrides,
      cacheStats: {
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        newInputTokens: 1,
        outputTokens: 1,
        calls: 1,
      },
    };
  }

  function createExecutedCommandLogs(): IMessage[] {
    return [
      {
        id: 'assistant-log-1',
        role: 'assistant',
        content: 'tool calls',
        timestamp: 1,
        toolCalls: [
          {
            id: 'tool-command',
            name: 'workspace_run_command',
            arguments: { command: 'npm', args: ['run', 'test'] },
          },
        ],
      },
      {
        id: 'tool-log-1',
        role: 'tool',
        content: '{}',
        timestamp: 2,
        toolResult: {
          toolCallId: 'tool-command',
          success: true,
          result: {
            command: 'npm',
            args: ['run', 'test'],
            status: 0,
            timedOut: false,
          },
        },
      },
    ];
  }

  beforeEach(() => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        apiKey: 'sk-test',
        fastModelEnabled: false,
      }),
      workspacePath: '/tmp/codepapr-test',
      sessions: [
        {
          id: 'session-1',
          name: '任务 1',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: {
        'session-1': [],
      },
      conversationStats: createEmptyConversation(),
      sessionConversationStats: {
        'session-1': createEmptyConversation(),
      },
       projectDiagnosticsReport: null,
         isLoading: false,
       loadingSessionId: null,
      queuedMessages: {},
      showSettings: false,
      settingsLoaded: true,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _sessionInputState: {},
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    createAgentMock.mockImplementation((...args: never[]) =>
      actualCreateAgentRef.current!.createAgent(...args)
    );
    createMainThreadAgentMock.mockImplementation((...args: never[]) =>
      actualCreateAgentRef.current!.createMainThreadAgent(...args)
    );
    createAgentMock.mockClear();
    createMainThreadAgentMock.mockClear();
    maybeGenerateContextCheckpointMock.mockReset();
    maybeGenerateContextCheckpointMock.mockImplementation(async () => null);
    invokeMock.mockClear();
    loadProjectStateMock.mockClear();
    saveProjectStateMock.mockClear();
    saveProjectStateWithPurgeMock.mockClear();
    saveProjectStateDirectMock.mockClear();
    loadAppSettingsMock.mockClear();
    saveAppSettingsMock.mockClear();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') {
        return {
          root: '',
          entries: [],
          truncated: false,
        };
      }

      if (command === 'note_recent_workspace') {
        return { settingsJson: null, dbPath: '' };
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });
  });

  it.each(['result', 'exception'])('reports failed MCP discovery without logging connection data (%s)', async mode => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const notice = vi.spyOn(toast, 'warning');
    useAgentStore.setState(state => ({ settings: {
      ...state.settings, lang: 'en', mcp: { ...state.settings.mcp, enabled: true, exposeTools: true },
    } }));
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions');
    if (mode === 'result') {
      discover.mockResolvedValueOnce({ definitions: [], toolMappings: [], errors: [
        { serverId: 'search', message: 'fixture-private' },
      ] });
    } else discover.mockRejectedValueOnce(new Error('fixture-private'));
    createAgentMock.mockReturnValue(createMockAgent({ chat: vi.fn(async () => createAgentResponse('ok')) }));
    await useAgentStore.getState().sendMessage('demo');
    expect(discover).toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('MCP'), expect.anything());
    const messages = [warn.mock.calls, notice.mock.calls].flat(2).map(item => item instanceof Error ? item.message : JSON.stringify(item));
    expect(messages.join(' ')).not.toContain('fixture-private');
  });

  it('skips MCP discovery in minimal mode even when a server is enabled', async () => {
    useAgentStore.setState(state => ({ settings: {
      ...state.settings, agentToolProfile: 'minimal',
      mcp: { ...state.settings.mcp, enabled: true, exposeTools: true,
        servers: state.settings.mcp.servers.map(server => ({ ...server, enabled: true })) },
    } }));
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions').mockResolvedValue({ definitions: [], toolMappings: [], errors: [] });
    createAgentMock.mockReturnValue(createMockAgent({ chat: vi.fn(async () => createAgentResponse('ok')) }));
    await useAgentStore.getState().sendMessage('demo');
    await useAgentStore.getState().ensureAgentForApp();
    expect(discover).not.toHaveBeenCalled();
  });

  it('persists cached project diagnostics into project state', async () => {
    const report: import('../utils/projectDiagnostics').ProjectDiagnosticsReport = {
      available: true,
      projectTypes: ['node'],
      primaryProjectType: 'node',
      packageManager: 'npm',
      packageJsonPath: 'package.json',
      stages: [],
      ranAt: 123,
      overallStatus: 'passed',
    };

    useAgentStore.getState().setProjectDiagnosticsReport(report);
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;

    expect(useAgentStore.getState().projectDiagnosticsReport).toEqual(report);
    expect(saveProjectStateDirectMock).toHaveBeenCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        projectDiagnosticsReport: report,
      }),
      expect.anything()
    );
  });

  it('restores the recent workspace and its saved sessions during settings load', async () => {
    loadAppSettingsMock.mockResolvedValueOnce({
      apiKey: 'sk-restored',
      recentWorkspaces: [{ path: '/tmp/restored-workspace', name: 'restored-workspace', lastOpenedAt: 1, pinned: false }],
    });
    loadSessionsMock.mockResolvedValueOnce([
      {
        id: 'session-restored',
        name: '恢复会话',
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        createdAt: 1,
      },
    ]);
    loadSessionMessagesMock.mockResolvedValueOnce(sessionHistory([
      {
        id: 'message-1',
        role: 'user',
        content: '之前的聊天',
        timestamp: 1,
      },
    ]));
    loadAllProjectMetaMock.mockResolvedValueOnce({
      active_session_id: 'session-restored',
      conversation_stats: createEmptyConversation(),
      session_conversation_stats: {
        'session-restored': createEmptyConversation(),
      },
      project_diagnostics_report: null,
    });

    await useAgentStore.getState().loadSettings();

    const state = useAgentStore.getState();
    expect(loadSessionsMock).toHaveBeenCalledWith('/tmp/restored-workspace', expect.any(Function));
    expect(state.workspacePath).toBe('/tmp/restored-workspace');
    expect(state.activeSessionId).toBe('session-restored');
    expect(state.sessions[0]?.id).toBe('session-restored');
    expect(state.messages[0]?.content).toBe('之前的聊天');
    expect(state.settings.recentWorkspaces[0]?.path).toBe('/tmp/restored-workspace');
  });

  it('keeps a temporarily unavailable recent project while restoring the next available one', async () => {
    loadAppSettingsMock.mockResolvedValueOnce({
      recentWorkspaces: [
        { path: '/tmp/busy', name: 'busy', lastOpenedAt: 2, pinned: false },
        { path: '/tmp/ready', name: 'ready', lastOpenedAt: 1, pinned: false },
      ],
    });
    loadSessionsMock.mockRejectedValueOnce(new Error('database busy')).mockResolvedValueOnce([]);
    loadAllProjectMetaMock.mockResolvedValueOnce({ active_session_id: null });
    await useAgentStore.getState().loadSettings();
    const state = useAgentStore.getState();
    expect(state.workspacePath).toBe('/tmp/ready');
    expect(state.settings.recentWorkspaces.map((entry) => entry.path)).toEqual(['/tmp/ready', '/tmp/busy']);
  });

  it('keeps an incompatible recent project visible and reports its path instead of creating a default', async () => {
    const notice = vi.spyOn(toast, 'error').mockReturnValue('incompatible');
    loadAppSettingsMock.mockResolvedValueOnce({
      recentWorkspaces: [{ path: '/tmp/future', name: 'future', lastOpenedAt: 2, pinned: true }],
    });
    loadSessionsMock.mockRejectedValueOnce(new Error('project-schema-too-new: version 99'));
    await useAgentStore.getState().loadSettings();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('/tmp/future'));
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('version 99'));
    expect(useAgentStore.getState().settings.recentWorkspaces[0]?.path).toBe('/tmp/future');
    expect(invokeMock.mock.calls.some(([command]) => command === 'ensure_default_project')).toBe(false);
  });

  it('does not persist settings when the initial settings load failed', async () => {
    loadAppSettingsMock.mockRejectedValueOnce(new Error('db locked'));
    await useAgentStore.getState().loadSettings();

    expect(useAgentStore.getState()._settingsPersistable).toBe(false);

    saveAppSettingsMock.mockClear();
    useAgentStore.getState().setSettings({ lang: 'en' });

    // 设置加载失败时内存中是默认值：绝不能回写磁盘（否则会清空最近项目、
    // 并把空 apiKey 当作"用户清除密钥"删掉 vault 里的 key）。
    expect(saveAppSettingsMock).not.toHaveBeenCalled();
    expect(useAgentStore.getState()._persistenceError).toBeTruthy();
  });

  it('restores the rendering preference and syncs a mode change without switching engines', async () => {
    expect(normalizeSettings({}).browserSoftwareRendering).toBe(false);
    loadAppSettingsMock.mockResolvedValueOnce({ browserSoftwareRendering: true });
    await useAgentStore.getState().loadSettings();
    expect(invokeMock).toHaveBeenCalledWith('set_browser_engine', {
      engine: 'embedded', softwareRendering: true,
    });
    invokeMock.mockClear();
    useAgentStore.getState().setSettings({ browserSoftwareRendering: false });
    expect(invokeMock).toHaveBeenCalledWith('set_browser_engine', {
      engine: 'embedded', softwareRendering: false,
    });
    expect(saveAppSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ browserSoftwareRendering: false }),
    );
  });

  it('persists settings when the initial settings load succeeded', async () => {
    await useAgentStore.getState().loadSettings();
    useAgentStore.setState({ _persistenceError: null });

    expect(useAgentStore.getState()._settingsPersistable).toBe(true);
    saveAppSettingsMock.mockClear();
    useAgentStore.getState().setSettings({ lang: 'en' });
    expect(saveAppSettingsMock).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState()._persistenceError).toBeFalsy();
  });

  it('setSettings 保留运行中回合的 agent（N7），空闲时才销毁', async () => {
    const destroy = vi.fn();
    const fakeAgent = { destroy } as unknown as import('../agent/WorkerBackedAgent').AgentRuntimeHandle;

    // 空闲：默认销毁进行中的 agent（配置已变，需按新配置重建）
    useAgentStore.setState({ _agent: fakeAgent, isLoading: false });
    useAgentStore.getState().setSettings({ lang: 'en' });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState()._agent).toBeNull();

    // 回合运行中：保存设置不得静默杀掉回合（agent 保留，回合用旧配置跑完）；
    // 但 model/promptKey 置空，强制下一条消息按新设置重建。
    useAgentStore.setState({
      _agent: fakeAgent,
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: 'old-key',
      _agentSessionId: 'session-1',
      isLoading: true,
    });
    useAgentStore.getState().setSettings({ lang: 'zh-TW' });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState()._agent).not.toBeNull();
    expect(useAgentStore.getState()._agentSessionId).toBe('session-1');
    expect(useAgentStore.getState()._agentModel).toBeNull();
    expect(useAgentStore.getState()._agentPromptKey).toBeNull();
    expect(useAgentStore.getState().settings.lang).toBe('zh-TW');

    // preserveAgent：纯 UI 变更（置顶/移除项目）不打断运行中的回合
    useAgentStore.setState({
      _agent: fakeAgent,
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: 'old-key',
      isLoading: false,
    });
    useAgentStore.getState().setSettings({ lang: 'en' }, { preserveAgent: true });
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState()._agent).not.toBeNull();
    expect(useAgentStore.getState()._agentModel).not.toBeNull();
  });

  it('clears a previous settings write failure once a settings save succeeds', async () => {
    await useAgentStore.getState().loadSettings();
    saveAppSettingsMock.mockRejectedValueOnce(new Error('fixture busy'));
    useAgentStore.getState().setSettings({ lang: 'zh-TW' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useAgentStore.getState()._persistenceError).toContain('fixture busy');

    useAgentStore.getState().setSettings({ lang: 'en' });
    // 等待串行队列 + 成功回调（两个微任务轮）
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useAgentStore.getState()._persistenceError).toBeNull();
  });

  it('records a persistence error when a settings save fails', async () => {
    await useAgentStore.getState().loadSettings();
    useAgentStore.setState({ _persistenceError: null });
    saveAppSettingsMock.mockClear();
    saveAppSettingsMock.mockRejectedValueOnce(new Error('disk full'));

    useAgentStore.getState().setSettings({ lang: 'en' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useAgentStore.getState()._persistenceError).toContain('disk full');
  });

  it('switches cache stats with the active session and persists them per conversation', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        state.sessions[0]!,
        {
          id: 'session-2',
          name: '任务 2',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now() + 1,
          updatedAt: Date.now() + 1,
        },
      ],
      sessionMessages: {
        ...state.sessionMessages,
        'session-2': [],
      },
      sessionConversationStats: {
        'session-1': {
          primary: {
            totalCacheRead: 100,
            totalCacheCreation: 10,
            totalInput: 20,
            totalOutput: 5,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 100,
            rounds: 2,
          },
          fast: {
            totalCacheRead: 0,
            totalCacheCreation: 0,
            totalInput: 0,
            totalOutput: 0,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 0,
            rounds: 0,
          },
          mentor: {
            totalCacheRead: 0,
            totalCacheCreation: 0,
            totalInput: 0,
            totalOutput: 0,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 0,
            rounds: 0,
          },
        },
        'session-2': {
          primary: {
            totalCacheRead: 7,
            totalCacheCreation: 3,
            totalInput: 4,
            totalOutput: 2,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 7,
            rounds: 1,
          },
          fast: {
            totalCacheRead: 0,
            totalCacheCreation: 0,
            totalInput: 0,
            totalOutput: 0,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 0,
            rounds: 0,
          },
          mentor: {
            totalCacheRead: 0,
            totalCacheCreation: 0,
            totalInput: 0,
            totalOutput: 0,
            promptCacheHitTokens: 0,
            promptCacheMissTokens: 0,
            calls: 0,
            rounds: 0,
          },
        },
      },
      conversationStats: {
        primary: {
          totalCacheRead: 100,
          totalCacheCreation: 10,
          totalInput: 20,
          totalOutput: 5,
          promptCacheHitTokens: 0,
          promptCacheMissTokens: 0,
          calls: 100,
          rounds: 2,
        },
        fast: {
          totalCacheRead: 0,
          totalCacheCreation: 0,
          totalInput: 0,
          totalOutput: 0,
          promptCacheHitTokens: 0,
          promptCacheMissTokens: 0,
          calls: 0,
          rounds: 0,
        },
        mentor: {
          totalCacheRead: 0,
          totalCacheCreation: 0,
          totalInput: 0,
          totalOutput: 0,
          promptCacheHitTokens: 0,
          promptCacheMissTokens: 0,
          calls: 0,
          rounds: 0,
        },
      },
    }));

    useAgentStore.getState().selectSession('session-2');

    let state = useAgentStore.getState();
    expect(state.activeSessionId).toBe('session-2');
    expect(state.conversationStats).toEqual({
      primary: {
        totalCacheRead: 7,
        totalCacheCreation: 3,
        totalInput: 4,
        totalOutput: 2,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 7,
        rounds: 1,
      },
      fast: {
        totalCacheRead: 0,
        totalCacheCreation: 0,
        totalInput: 0,
        totalOutput: 0,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 0,
        rounds: 0,
      },
      mentor: {
        totalCacheRead: 0,
        totalCacheCreation: 0,
        totalInput: 0,
        totalOutput: 0,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 0,
        rounds: 0,
      },
    });
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;
    expect(saveProjectStateDirectMock).toHaveBeenLastCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        sessionConversationStats: expect.objectContaining({
          'session-1': expect.objectContaining({ primary: expect.objectContaining({ totalCacheRead: 100 }) }),
          'session-2': expect.objectContaining({ primary: expect.objectContaining({ totalCacheRead: 7 }) }),
        }),
      }),
      expect.anything()
    );

    useAgentStore.getState().selectSession('session-1');
    state = useAgentStore.getState();
    expect(state.conversationStats).toEqual({
      primary: {
        totalCacheRead: 100,
        totalCacheCreation: 10,
        totalInput: 20,
        totalOutput: 5,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 100,
        rounds: 2,
      },
      fast: {
        totalCacheRead: 0,
        totalCacheCreation: 0,
        totalInput: 0,
        totalOutput: 0,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 0,
        rounds: 0,
      },
      mentor: {
        totalCacheRead: 0,
        totalCacheCreation: 0,
        totalInput: 0,
        totalOutput: 0,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 0,
        calls: 0,
        rounds: 0,
      },
    });
  });

  it('preserves other session histories when the active session appends new messages', async () => {
    const chat = vi.fn(async () => createAgentResponse('当前会话的新回复'));
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        state.sessions[0]!,
        {
          id: 'session-2',
          name: '任务 2',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now() + 1,
          updatedAt: Date.now() + 1,
        },
      ],
      sessionMessages: {
        'session-1': [],
        'session-2': [
          {
            id: 'message-session-2',
            role: 'user',
            content: '会话 2 的旧历史',
            timestamp: 1,
          },
        ],
      },
      sessionConversationStats: {
        'session-1': createEmptyConversation(),
        'session-2': createEmptyConversation(),
      },
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    }));

    await useAgentStore.getState().sendMessage('处理当前会话', '处理当前会话', 'agent');

    const state = useAgentStore.getState();
    expect(state.sessionMessages['session-2']).toEqual([
      {
        id: 'message-session-2',
        role: 'user',
        content: '会话 2 的旧历史',
        timestamp: 1,
      },
    ]);
    expect(saveProjectStateDirectMock).toHaveBeenLastCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        sessionMessages: expect.objectContaining({
          'session-2': expect.arrayContaining([
            expect.objectContaining({
              content: '会话 2 的旧历史',
            }),
          ]),
        }),
      }),
      expect.anything()
    );
  });

  it('/compact 后销毁旧 agent 并清空句柄，下一回合用压缩后的历史重建（不再全量照发）', async () => {
    maybeGenerateContextCheckpointMock.mockResolvedValueOnce({
      message: {
        id: 'checkpoint-1',
        role: 'assistant',
        content: '已压缩',
        timestamp: Date.now(),
        contextCheckpoint: {
          version: 1,
          summary: '压缩摘要',
          sourceMessageCount: 2,
          sourceChars: 500,
          model: 'local',
          createdAt: Date.now(),
          language: 'zh-CN',
          compactionId: 'compact-test-1',
        },
        isStreaming: false,
      },
      modelTier: 'local',
      insertIndex: 1,
    });

    const destroy = vi.fn();
    const mockAgent = createMockAgent({ destroy });
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        {
          id: 'session-1',
          name: '任务 1',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      activeSessionId: 'session-1',
      sessionMessages: {
        'session-1': [
          { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
          { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
        ],
      },
      messages: [
        { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
        { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
      ],
      _agent: mockAgent,
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: 'key-1',
      _agentSessionId: 'session-1',
    }));

    await useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');

    // 旧实现：只插入 checkpoint 消息，_agent 原样复用（下一回合全量历史照发）。
    const state = useAgentStore.getState();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(state._agent).toBeNull();
    expect(state._agentSessionId).toBeNull();
    expect(state._agentModel).toBeNull();
    expect(state._agentPromptKey).toBeNull();
    expect(state.sessionMessages['session-1']).toContainEqual(
      expect.objectContaining({ id: 'checkpoint-1', content: '已压缩' })
    );
  });

  it('/compact 回合在飞时不销毁 agent（留给回合后自动压缩处理）', async () => {
    maybeGenerateContextCheckpointMock.mockResolvedValueOnce({
      message: {
        id: 'checkpoint-1',
        role: 'assistant',
        content: '已压缩',
        timestamp: Date.now(),
        contextCheckpoint: {
          version: 1,
          summary: '压缩摘要',
          sourceMessageCount: 2,
          sourceChars: 500,
          model: 'local',
          createdAt: Date.now(),
          language: 'zh-CN',
          compactionId: 'compact-test-1',
        },
        isStreaming: false,
      },
      modelTier: 'local',
      insertIndex: 1,
    });

    const destroy = vi.fn();
    const mockAgent = createMockAgent({ destroy });
    useAgentStore.setState((state) => ({
      ...state,
      activeSessionId: 'session-1',
      sessionMessages: {
        'session-1': [
          { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
          { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
        ],
      },
      messages: [
        { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
        { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
      ],
      isLoading: true,
      loadingSessionId: 'session-1',
      _agent: mockAgent,
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: 'key-1',
      _agentSessionId: 'session-1',
    }));

    await useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');

    const state = useAgentStore.getState();
    expect(destroy).not.toHaveBeenCalled();
    expect(state._agent).toBe(mockAgent);
  });

  it('#15 /compact 压缩模型调用期间用户清空消息：checkpoint 丢弃，已删内容不以摘要复活', async () => {
    maybeGenerateContextCheckpointMock.mockImplementationOnce(async () => {
      // 模拟：压缩模型调用期间用户清空了会话
      useAgentStore.setState({
        sessionMessages: { 'session-1': [] },
        messages: [],
      });
      return {
        message: {
          id: 'checkpoint-stale',
          role: 'assistant',
          content: '被删除内容的摘要',
          timestamp: Date.now(),
          contextCheckpoint: {
            version: 1,
            summary: '已删内容',
            sourceMessageCount: 2,
            sourceChars: 500,
            model: 'local',
            createdAt: Date.now(),
            language: 'zh-CN',
          },
          isStreaming: false,
        },
        modelTier: 'local',
        insertIndex: 1,
      };
    });

    const destroy = vi.fn();
    useAgentStore.setState((state) => ({
      ...state,
      activeSessionId: 'session-1',
      sessionMessages: {
        'session-1': [
          { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
          { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
        ],
      },
      messages: [
        { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
        { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
      ],
      _agent: createMockAgent({ destroy }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: 'key-1',
      _agentSessionId: 'session-1',
    }));

    await useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');

    // 旧实现：insertIndex 被 clamp 到末尾 → 已删除内容以摘要形式复活
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.some((m) => m.id === 'checkpoint-stale')).toBe(false);
    // 基座失效时也不销毁 agent（checkpoint 未应用）
    expect(destroy).not.toHaveBeenCalled();
  });

  it('#14 回合后不再整文件重写 memory.md（consolidation 退役，ADR-008）', async () => {
    const longMemory = Array.from({ length: 210 }, (_, i) => `line-${i}`).join('\n');
    const memoryWrites: Array<Record<string, unknown>> = [];
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/memory.md') {
        return {
          path: '.CodePapr/memory.md',
          content: longMemory,
          bytes: 100,
        };
      }
      if (command === 'write_text_file') {
        memoryWrites.push((args ?? {}) as Record<string, unknown>);
        return { path: String(args?.relativePath), bytes: 1, encoding: null };
      }
      throw new Error(`Unexpected invoke: ${command}`);
    });

    useAgentStore.setState((state) => ({
      ...state,
      _agent: createMockAgent({ chat: vi.fn(async () => createAgentResponse('回复')) }),
      _agentModel: 'deepseek-v4-pro',
      _agentSessionId: 'session-1',
    }));

    await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

    // 旧实现：回合后 consolidation 读改写 memory.md；退役后
    // 回合结束只走 ledger persist，绝不 write_text_file 覆盖 memory.md。
    expect(
      memoryWrites.filter((w) => w.relativePath === '.CodePapr/memory.md')
    ).toHaveLength(0);
  });

  it('v5：MEMORY.md 每回合读入并注入会话 Bootstrap（废账本与 Recall）', async () => {
    const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
    const readMemory = vi.fn<() => Promise<string | null>>().mockResolvedValue('- 用户偏好中文回复');
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      invokeCalls.push({ command, args });
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      if (command === 'read_memory_file') return readMemory();
      if (command === 'read_text_file') {
        return { path: String(args?.relativePath), content: '', bytes: 0 };
      }
      return undefined;
    });
    const chat = vi.fn(async () => createAgentResponse('回复'));
    createAgentMock.mockImplementation(() => createMockAgent({ chat }));

    await useAgentStore.getState().openWorkspace('/tmp/memory-md-workspace');
    await useAgentStore.getState().sendMessage('你好', '你好', 'agent');

    // 每回合直读文件（无冻结缓存、无 recall 检索 IPC）。
    expect(
      invokeCalls.some(
        (c) => c.command === 'read_memory_file' && c.args?.workspacePath === '/tmp/memory-md-workspace'
      )
    ).toBe(true);
    expect(invokeCalls.some((c) => c.command === 'search_memory_for_recall')).toBe(false);

    // 文件内容进入会话 Bootstrap（createAgent 第 6 参 runtime.sessionBootstrapPrompt）。
    const runtimeArg = createAgentMock.mock.calls.at(-1)?.[5] as
      | { sessionBootstrapPrompt?: string }
      | undefined;
    expect(runtimeArg?.sessionBootstrapPrompt).toContain('用户偏好中文回复');

    readMemory.mockRejectedValue(new Error('temporary read failure'));
    await useAgentStore.getState().sendMessage('继续', '继续', 'agent');
    expect(chat).toHaveBeenCalledTimes(2);
    expect(createAgentMock.mock.calls.at(-1)?.[5]?.sessionBootstrapPrompt).toContain('用户偏好中文回复');

    readMemory.mockResolvedValue(null);
    await useAgentStore.getState().sendMessage('再继续', '再继续', 'agent');
    expect(chat).toHaveBeenCalledTimes(3);
    expect(createAgentMock.mock.calls.at(-1)?.[5]?.sessionBootstrapPrompt).not.toContain('用户偏好中文回复');
  });

  it('persists the recent workspace path after opening a workspace', async () => {
    useAgentStore.setState({ _settingsPersistable: true });
    saveAppSettingsMock.mockClear();
    await useAgentStore.getState().openWorkspace('/tmp/restored-workspace');

    expect(invokeMock).toHaveBeenCalledWith('note_recent_workspace', {
      path: '/tmp/restored-workspace',
    });
    expect(useAgentStore.getState().settings.recentWorkspaces[0]?.path).toBe('/tmp/restored-workspace');
    expect(saveAppSettingsMock).not.toHaveBeenCalled();
  });

  it('does not open the default workspace over an explicit selection that is still loading', async () => {
    useAgentStore.getState().closeWorkspace();
    const invoke = invokeMock.getMockImplementation()!;
    let resolveDefault!: (value: { path: string }) => void;
    let resolveSelection!: (value: ProjectSessionMeta[]) => void;
    const defaultResult = new Promise<{ path: string }>((resolve) => { resolveDefault = resolve; });
    const selectedSessions = new Promise<ProjectSessionMeta[]>((resolve) => { resolveSelection = resolve; });
    invokeMock.mockImplementation((command, args) => (
      command === 'ensure_default_project' ? defaultResult : invoke(command, args)
    ));
    let selectionLoading = false;
    loadSessionsMock.mockImplementationOnce(() => {
      selectionLoading = true;
      return selectedSessions;
    });
    const automatic = useAgentStore.getState().ensureDefaultWorkspace();
    const explicit = useAgentStore.getState().openWorkspace('/tmp/selected-workspace');
    try {
      await waitForCondition(() => selectionLoading);
      expect(selectionLoading).toBe(true);
      expect(useAgentStore.getState().workspacePath).toBe('');
      resolveDefault({ path: '/tmp/default-workspace' });
      await expect(automatic).resolves.toBeNull();
      expect(loadSessionsMock).not.toHaveBeenCalledWith('/tmp/default-workspace', expect.any(Function));
      resolveSelection([]);
      await explicit;
      expect(useAgentStore.getState().workspacePath).toBe('/tmp/selected-workspace');
    } finally {
      resolveDefault({ path: '/tmp/default-workspace' });
      resolveSelection([]);
      await Promise.all([automatic, explicit]);
      invokeMock.mockImplementation(invoke);
    }
  });

  it('applies sqlite-backed skill enablement when loading project config', async () => {
    loadAllProjectMetaMock.mockResolvedValueOnce({
      active_session_id: null,
      skill_enabled_by_id: {
        search: false,
        'junk-string': 'yes',
        'junk-number': 1,
      },
      conversation_stats: createEmptyConversation(),
      session_conversation_stats: {},
      project_diagnostics_report: null,
    });
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_workspace_files') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === '.CodePapr/skills') {
          return {
            root: relativePath,
            entries: [
              { path: '.CodePapr/skills/search', name: 'search', kind: 'dir', isDir: true },
              { path: '.CodePapr/skills/search/SKILL.md', name: 'SKILL.md', kind: 'file' },
            ],
            truncated: false,
          };
        }
        return {
          root: relativePath,
          entries: [],
          truncated: false,
        };
      }

      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/skills/search/SKILL.md') {
        return {
          path: '.CodePapr/skills/search/SKILL.md',
          content: '---\nname: 搜索\ndescription: 搜索资料\n---\n优先查官方文档。',
          bytes: 32,
        };
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });

    await useAgentStore.getState().openWorkspace('/tmp/skills-workspace');
    await waitForCondition(() => useAgentStore.getState()._skillDefinitions.length === 1);

    expect(useAgentStore.getState()._skillDefinitions[0]).toMatchObject({
      id: 'search',
      enabled: false,
    });
    // DB 里的脏数据（非布尔值）在加载时即被过滤，只保留合法条目。
    expect(useAgentStore.getState().skillEnabledById).toEqual({ search: false });
  });

  it('does not run startup diagnostics just because a workspace was opened', async () => {
    vi.useFakeTimers();

    try {
      await useAgentStore.getState().openWorkspace('/tmp/startup-workspace');
      await vi.advanceTimersByTimeAsync(5_000);

      expect(
        invokeMock.mock.calls.some(([command]) => command === 'run_workspace_command')
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes changed-file intelligence asynchronously and auto-starts a repair flow after failed post-mutation diagnostics', async () => {
    vi.useFakeTimers();
    const originalSendMessage = useAgentStore.getState().sendMessage;

    try {
      const sendMessageMock = vi.fn(async (..._args: unknown[]) => true);
      invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        if (command === 'list_workspace_files') {
          return {
            root: '/tmp/mutated-workspace',
            entries: [
              {
                path: 'package.json',
                name: 'package.json',
                isDir: false,
                bytes: 64,
              },
            ],
            truncated: false,
          };
        }

        if (command === 'read_text_file') {
          const relativePath = String(args?.relativePath ?? '');
          if (relativePath === 'package.json') {
            return {
              path: relativePath,
              content: JSON.stringify({
                name: 'codepapr-test',
                scripts: {
                  lint: 'eslint .',
                },
              }),
              bytes: 0,
            };
          }

          if (relativePath === 'src/App.tsx') {
            return {
              path: relativePath,
              content: 'export const App = () => null;\n',
              bytes: 0,
            };
          }
        }

        if (command === 'lsp_open_document') {
          return {
            message: {
              opened: true,
              diagnostics: [],
              server: {
                languageId: 'typescript',
                serverFamily: 'typescript',
                running: true,
                command: 'typescript-language-server --stdio',
                toolOrigin: 'managed',
                toolSource: 'workspace',
                toolLabel: 'typescript-language-server',
                managedCachePath: null,
                pid: 234,
                openDocuments: 1,
                stderrTail: [],
              },
            },
          };
        }

        if (command === 'lsp_request') {
          return {
            message: {
              result: [],
            },
          };
        }

        if (command === 'run_workspace_command') {
          return {
            command: 'npm',
            args: ['run', 'lint'],
            status: 1,
            stdout: '',
            stderr: 'src/App.tsx:1:1 type failure',
            timedOut: false,
          };
        }

        throw new Error(`Unexpected invoke call: ${command}`);
      });

      useAgentStore.setState((state) => ({
        ...state,
        workspacePath: '/tmp/mutated-workspace',
        isLoading: false,
        settings: normalizeSettings({
          apiKey: 'sk-test',
          fastModelEnabled: false,
        }),
        sendMessage: sendMessageMock as typeof state.sendMessage,
      }));

      useAgentStore.getState().noteWorkspaceMutation(['src/App.tsx']);

      await vi.advanceTimersByTimeAsync(80);
      expect(
        (invokeMock.mock.calls as Array<[string, Record<string, unknown>?]>).some(
          ([command, args]) => command === 'lsp_open_document' && args?.relativePath === 'src/App.tsx'
        )
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(700);
      expect(
        invokeMock.mock.calls.some(([command]) => command === 'run_workspace_command')
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      // 诊断明细内嵌在修复提示词里；报告对象不再作为参数注入每轮 prompt。
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.stringContaining('src/App.tsx'),
        '后台诊断发现问题，自动进入修复流',
        'agent'
      );
      expect(String(sendMessageMock.mock.calls[0]?.[0])).toContain('诊断失败项');
    } finally {
      useAgentStore.setState({ sendMessage: originalSendMessage });
      vi.useRealTimers();
    }
  });

  it('purges deleted session content from project storage when deleting a session', async () => {
    saveProjectStateDirectMock.mockClear();
    deleteSessionByIdMock.mockClear();
    useAgentStore.setState((state) => ({
      ...state,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: '要删除的会话内容',
          timestamp: 1,
        },
      ],
      sessionMessages: {
        'session-1': [
          {
            id: 'message-1',
            role: 'user',
            content: '要删除的会话内容',
            timestamp: 1,
          },
        ],
      },
    }));

    useAgentStore.getState().deleteSession('session-1');

    expect(deleteSessionByIdMock).toHaveBeenCalledExactlyOnceWith(
      '/tmp/codepapr-test', 'session-1', expect.objectContaining({ archived: false }),
    );
    await vi.waitFor(() => expect(saveProjectStateDirectMock).toHaveBeenCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        sessions: [],
        sessionMessages: {},
      }),
      expect.objectContaining({ purgeDeletedContent: true })
    ));
    expect(deleteSessionByIdMock.mock.invocationCallOrder[0]).toBeLessThan(saveProjectStateDirectMock.mock.invocationCallOrder[0]);
    expect(useAgentStore.getState().sessions).toEqual([]);
  });

  it('purges deleted message content from project storage when clearing messages', async () => {
    const chat = vi.fn(async () => createAgentResponse('旧 agent 不应复用'));
    useAgentStore.setState((state) => ({
      ...state,
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: '待清空的消息',
          timestamp: 1,
        },
      ],
      sessionMessages: {
        'session-1': [
          {
            id: 'message-1',
            role: 'user',
            content: '待清空的消息',
            timestamp: 1,
          },
        ],
      },
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: '旧系统提示词',
    }));

    useAgentStore.getState().clearMessages();
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;

    expect(saveProjectStateDirectMock).toHaveBeenCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        sessionMessages: {
          'session-1': [],
        },
      }),
      expect.objectContaining({ purgeDeletedContent: true })
    );
    expect(useAgentStore.getState().messages).toEqual([]);
    expect(useAgentStore.getState()._agent).toBeNull();
    expect(useAgentStore.getState()._agentModel).toBeNull();
    expect(useAgentStore.getState()._agentPromptKey).toBeNull();
  });

  it('does not inject diagnostics or project overview into the per-turn prompt (agent fetches via tools)', async () => {
    const chat = vi.fn(async (prompt: string) => {
      void prompt;
      return createAgentResponse('已完成 App.tsx 静态错误修复。');
    });
    const diagnosticsReport: import('../utils/projectDiagnostics').ProjectDiagnosticsReport = {
      available: true,
      projectTypes: ['node'],
      primaryProjectType: 'node',
      packageManager: 'npm',
      packageJsonPath: 'package.json',
      ranAt: 1,
      overallStatus: 'failed',
      stages: [
        {
          id: 'typecheck' as const,
          scriptName: 'build',
          label: 'build',
          command: 'npm',
          args: ['run', 'build'],
          fallback: false,
          success: false,
          status: 1,
          timedOut: false,
          stdout: '',
          stderr: 'src/App.tsx:3:14 error Cannot find name foo',
          excerpt: 'src/App.tsx:3:14 error Cannot find name foo',
        },
      ],
    };

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: null,
      // Even with a failing report in the store, the per-turn prompt must
      // stay lean: the agent decides when to run diagnostics / graph itself.
      projectDiagnosticsReport: diagnosticsReport,
    });

    await useAgentStore
      .getState()
      .sendMessage('修复 App.tsx 里的静态错误', '修复 App.tsx 里的静态错误', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String(chat.mock.calls[0]?.[0]);
    expect(prompt).toContain('# CodePapr AGENT 模式');
    expect(prompt).toContain('修复 App.tsx 里的静态错误');
    expect(prompt).not.toContain('## 项目诊断');
    expect(prompt).not.toContain('src/App.tsx:3:14');
    expect(prompt).not.toContain('## 项目结构概览');
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages[0]?.promptContent).not.toContain('## 项目诊断');
    expect(sessionMessages[0]?.content).toBe('修复 App.tsx 里的静态错误');
  });

  it('expands custom slash commands inline commands before sending to the agent', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === '.CodePapr/commands/branch.md') {
          return {
            path: relativePath,
            content: '当前分支：!`git branch --show-current`\n请处理：$ARGUMENTS',
            bytes: 0,
          };
        }
      }

      if (command === 'run_workspace_command') {
        return {
          command: 'git',
          args: ['branch', '--show-current'],
          status: 0,
          stdout: 'main\n',
          stderr: '',
          timedOut: false,
        };
      }

      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('/branch src/App.tsx', '/branch src/App.tsx', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('当前分支：main');
    expect(String(chat.mock.calls[0]?.[0])).toContain('请处理：src/App.tsx');
    expect(invokeMock).toHaveBeenCalledWith(
      'run_workspace_command',
      expect.objectContaining({
        workspacePath: '/tmp/codepapr-test',
        command: 'git',
        args: ['branch', '--show-current'],
        timeoutSeconds: 30,
      })
    );
  });

  it('slash 模板只用命令行参数，附件正文追加在展开结果之后', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const command = '/review src/App.tsx';
    const attached = `${command}\n\n--- notes.md ---\nSECRET_SHOULD_NOT_BE_AN_ARG`;
    await useAgentStore.getState().sendMessage(attached, command, 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String(chat.mock.calls[0]?.[0]);
    expect(prompt).toContain('请以严格代码审查方式检查 src/App.tsx。');
    expect(prompt).not.toMatch(/检查 src\/App\.tsx\s+---/);
    expect(prompt).toContain('--- notes.md ---');
    expect(prompt).toContain('SECRET_SHOULD_NOT_BE_AN_ARG');
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages[0]?.content).toBe(command);
  });

  it('slash 引号参数进入模板时不含引号', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage(
      '/review "src/auth service"',
      '/review "src/auth service"',
      'agent'
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('检查 src/auth service');
    expect(String(chat.mock.calls[0]?.[0])).not.toContain('"src/auth service"');
  });

  it('shows command descriptions in /help', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_workspace_files') {
        return {
          root: '',
          entries: [{ path: '.CodePapr/commands/ship.md', name: 'ship.md', kind: 'file' }],
          truncated: false,
        };
      }

      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/commands/ship.md') {
        return {
          path: '.CodePapr/commands/ship.md',
          content: '---\ndescription: 发布当前工作区改动\n---\n请发布：$ARGUMENTS',
          bytes: 0,
        };
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });

    await useAgentStore.getState().sendMessage('/help', '/help', 'agent');

    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    const helpMessage = sessionMessages.at(-1)?.content ?? '';
    expect(helpMessage).toContain('/help (或 /commands): 查看命令说明');
    expect(helpMessage).toContain('/undo: 撤销上一次对话重置');
    expect(helpMessage).toContain('/review: 审查当前改动或指定范围');
    expect(helpMessage).toContain('/ship: 发布当前工作区改动');
  });

  it('/undo 无可撤销操作时给出提示并不发给模型', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _pendingRestoreUndos: [],
    });

    const consumed = await useAgentStore.getState().sendMessage('/undo', '/undo', 'agent');
    expect(consumed).toBe(true);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('没有可撤销的重置操作');
  });

  it('重置后通过 /undo 命令可成功撤销重置', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _pendingRestoreUndos: [
        {
          sessionId: 'session-1',
          workspacePath: '/tmp/ws',
          truncatedMessages: [
            { id: 'm-old', role: 'user', content: '之前的问题', timestamp: 1 },
          ],
          removedCheckpoints: {},
          filesRestored: false,
          backupSha: null,
        },
      ],
      workspacePath: '/tmp/ws',
    });

    const consumed = await useAgentStore.getState().sendMessage('/undo', '/undo', 'agent');
    expect(consumed).toBe(true);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('已撤销重置 · 对话已恢复');
    expect(sessionMessages.at(-1)?.content).not.toContain('文件已恢复');
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });

  it('未知 slash 命令提示 /help，不发给模型', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const consumed = await useAgentStore.getState().sendMessage('/not-a-real-cmd', '/not-a-real-cmd', 'agent');

    expect(consumed).toBe(true);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('未知命令 /not-a-real-cmd');
  });

  it('/fix 无参数时提示用法并保留草稿', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const consumed = await useAgentStore.getState().sendMessage('/fix', '/fix', 'agent');

    expect(consumed).toBe(false);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('需要参数');
  });

  it('/review 无参数时默认审查最近的改动', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('/review', '/review', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('最近的改动');
  });

  it('ask 模式下变更类命令改成只读包装', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('/fix 登录按钮无响应', '/fix 登录按钮无响应', 'ask');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('只读模式');
    expect(String(chat.mock.calls[0]?.[0])).toContain('登录按钮无响应');
  });

  it('ask 模式下拒绝 /goal', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const consumed = await useAgentStore.getState().sendMessage('/goal exec:npm test', '/goal exec:npm test', 'ask');

    expect(consumed).toBe(false);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('/goal');
  });

  it('回合进行中不展开模板命令', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      isLoading: true,
      loadingSessionId: 'session-1',
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const consumed = await useAgentStore.getState().sendMessage('/review src/', '/review src/', 'agent');

    expect(consumed).toBe(false);
    expect(chat).not.toHaveBeenCalled();
  });

  it('自定义命令 agent frontmatter 委派给子代理', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/commands/ship.md') {
        return {
          path: '.CodePapr/commands/ship.md',
          content: '---\nagent: explore\n---\n请发布：$ARGUMENTS',
          bytes: 0,
        };
      }
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentDefinitions: [{ name: 'explore', description: 'e', mode: 'subagent', prompt: 'p' }],
    });

    await useAgentStore.getState().sendMessage('/ship prod', '/ship prod', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('explore');
    expect(String(chat.mock.calls[0]?.[0])).toContain('请发布：prod');
  });

  it('@explore 开头的消息强制委派给子代理', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentDefinitions: [
        { name: 'explore', description: 'e', mode: 'subagent', prompt: 'p' },
        { name: 'scout', description: 's', mode: 'subagent', prompt: 'p' },
      ],
    });

    await useAgentStore.getState().sendMessage('@explore 查鉴权', '@explore 查鉴权', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String(chat.mock.calls[0]?.[0]);
    expect(prompt).toContain('explore');
    expect(prompt).toContain('查鉴权');
    expect(prompt).toContain('task');
  });

  it('@explore @scout 要求同回合并行委派', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentDefinitions: [
        { name: 'explore', description: 'e', mode: 'subagent', prompt: 'p' },
        { name: 'scout', description: 's', mode: 'subagent', prompt: 'p' },
      ],
    });

    await useAgentStore.getState().sendMessage(
      '@explore @scout 查登录实现和官方文档',
      '@explore @scout 查登录实现和官方文档',
      'agent'
    );

    expect(chat).toHaveBeenCalledTimes(1);
    const prompt = String(chat.mock.calls[0]?.[0]);
    expect(prompt).toContain('并行');
    expect(prompt).toContain('explore');
    expect(prompt).toContain('scout');
    expect(prompt).toContain('查登录实现和官方文档');
  });

  it('mode: primary 的 agent 可通过 @ 委派', async () => {
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentDefinitions: [{ name: 'reviewer', description: 'r', mode: 'primary', prompt: 'p' }],
    });

    await useAgentStore.getState().sendMessage('@reviewer 查鉴权', '@reviewer 查鉴权', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('reviewer');
    expect(String(chat.mock.calls[0]?.[0])).toContain('查鉴权');
  });

  it('自定义命令引用未知 agent 时拒绝发送', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/commands/ship.md') {
        return {
          path: '.CodePapr/commands/ship.md',
          content: '---\nagent: missing-bot\n---\n请发布：$ARGUMENTS',
          bytes: 0,
        };
      }
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
      _agentDefinitions: [{ name: 'explore', description: 'e', mode: 'subagent', prompt: 'p' }],
    });

    const consumed = await useAgentStore.getState().sendMessage('/ship prod', '/ship prod', 'agent');

    expect(consumed).toBe(false);
    expect(chat).not.toHaveBeenCalled();
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(sessionMessages.at(-1)?.content ?? '').toContain('missing-bot');
  });

  it('自定义命令 model 覆盖主模型名', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'read_text_file' && args?.relativePath === '.CodePapr/commands/ship.md') {
        return {
          path: '.CodePapr/commands/ship.md',
          content: '---\nmodel: custom-override-model\n---\n请发布：$ARGUMENTS',
          bytes: 0,
        };
      }
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });
    const chat = vi.fn(async (prompt: string) => createAgentResponse(`收到：${prompt}`));
    createAgentMock.mockImplementation(() => createMockAgent({ chat }));
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('/ship prod', '/ship prod', 'agent');

    expect(createAgentMock).toHaveBeenCalled();
    const runtimeArg = createAgentMock.mock.calls.find((call) =>
      Boolean((call[4] as { model?: string } | undefined)?.model)
    )?.[4] as { model?: string } | undefined;
    expect(runtimeArg?.model).toBe('custom-override-model');
  });

  it('keeps auto-continuing until a final execution result arrives', async () => {
    const replies = [
      '我先检查一下相关实现，然后继续修改。',
      '接下来需要更新 script.js 和 package.json。',
      '已完成修改，并执行 npm run test 验证通过。',
    ];
    const chat = vi.fn(async (_prompt: string) => {
      return createAgentResponse(replies.shift() ?? '已完成');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('按他的计划继续运行', '按他的计划继续运行', 'agent');

    const state = useAgentStore.getState();
    const sessionMessages = state.sessionMessages['session-1'] ?? [];
    const visibleMessages = sessionMessages.filter((message) => !message.hidden);
    const hiddenMessages = sessionMessages.filter((message) => message.hidden);

    expect(chat).toHaveBeenCalledTimes(1);
    expect(String(chat.mock.calls[0]?.[0])).toContain('# CodePapr AGENT 模式');
    expect(String(chat.mock.calls[0]?.[0])).toContain('按他的计划继续运行');

    expect(visibleMessages).toHaveLength(2);
    expect(visibleMessages[0]?.role).toBe('user');
    expect(visibleMessages[1]?.role).toBe('assistant');
    expect(visibleMessages[1]?.agentStep).toBe(1);
    expect(visibleMessages[1]?.content).toContain('我先检查一下相关实现');

    expect(hiddenMessages.filter((message) => message.role === 'user')).toHaveLength(0);
    expect(hiddenMessages.filter((message) => message.role === 'assistant')).toHaveLength(1);
    const hiddenExecutionSummary = hiddenMessages.find((message) => message.role === 'assistant');
    expect(hiddenExecutionSummary?.content).toContain('执行证据摘要');
    expect(hiddenExecutionSummary?.carryForwardInContext).toBe(true);
    const restoredMessages = buildEffectiveContextMessages(sessionMessages);
    expect(restoredMessages.some((message) => message.content.includes('执行证据摘要'))).toBe(true);
    expect(state.isLoading).toBe(false);
    expect(state.conversationStats.primary.rounds).toBe(1);
  });

  it('does not schedule an internal retry when the first reply is still planning work', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce(createAgentResponse('我先检查一下相关实现，然后继续修改。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('按他的计划继续运行', '按他的计划继续运行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(visibleMessages[1]?.content).toContain('我先检查一下');
    expect(visibleMessages[1]?.isStreaming).toBe(false);
  });

  it('keeps a partial-progress reply as the final visible message when the model stops there', async () => {
    const chat = vi
      .fn()
      .mockResolvedValueOnce(
        createAgentResponse('已修改 agentStore.ts 的一部分，还需要继续拆分消息气泡并补验证。')
      );

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续修改代码', '继续修改代码', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(visibleMessages[1]?.content).toContain('还需要继续拆分消息气泡并补验证');
  });

  it('preserves full streamed content and reasoning instead of overwriting them with the last fragment', async () => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'reasoning-delta', delta: '第一段思考\n' });
      onEvent?.({ type: 'reasoning-delta', delta: '第二段思考' });
      onEvent?.({ type: 'content-delta', delta: '第一段回复\n' });
      onEvent?.({ type: 'content-delta', delta: '第二段回复' });

      return createAgentResponse('第二段回复', {
        reasoningContent: '第二段思考',
      });
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(visibleMessages).toHaveLength(2);
    expect(visibleMessages[1]?.content).toBe('第一段回复\n第二段回复');
    expect(visibleMessages[1]?.reasoningContent).toBe('第一段思考\n第二段思考');
  });

  it('clears partial streamed content and reasoning on stream-restart so a retried attempt does not duplicate', async () => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'reasoning-delta', delta: '中断前的思考' });
      onEvent?.({ type: 'content-delta', delta: '中断前的回复' });
      onEvent?.({ type: 'stream-restart', attempt: 1, maxRetries: 3 });
      onEvent?.({ type: 'reasoning-delta', delta: '完整思考' });
      onEvent?.({ type: 'content-delta', delta: '完整回复' });

      return createAgentResponse('完整回复', {
        reasoningContent: '完整思考',
      });
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(visibleMessages).toHaveLength(2);
    expect(visibleMessages[1]?.content).toBe('完整回复');
    expect(visibleMessages[1]?.reasoningContent).toBe('完整思考');
  });

  it('shows a reconnect status on request-retry and keeps the partial state intact', async () => {
    let statusTextDuringRetry: string | undefined;
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'request-retry', attempt: 2, maxRetries: 6 });
      // 事件处理是同步的：此刻状态栏应已显示重试进度
      statusTextDuringRetry = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant')?.statusText;
      onEvent?.({ type: 'content-delta', delta: '恢复后的回复' });

      return createAgentResponse('恢复后的回复');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(visibleMessages).toHaveLength(2);
    expect(visibleMessages[1]?.content).toBe('恢复后的回复');
    expect(statusTextDuringRetry).toContain('2/6');
  });

  it('shows a wait status on stream-wait while keeping streamed reasoning intact', async () => {
    let statusDuringWait: string | undefined;
    let reasoningDuringWait: string | undefined;
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'reasoning-delta', delta: '已经流出的思考' });
      onEvent?.({ type: 'stream-wait', waitMs: 45_000 });
      // 事件处理是同步的：此刻状态栏应显示「仍在等待」，且已有思考不被清空
      const assistant = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant');
      statusDuringWait = assistant?.statusText;
      reasoningDuringWait = assistant?.reasoningContent;
      onEvent?.({ type: 'reasoning-delta', delta: '继续输出' });
      const afterDelta = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant');
      // 真实输出恢复后等待提示必须被清掉
      expect(afterDelta?.statusText).toBeUndefined();

      return createAgentResponse('完成', {
        reasoningContent: '已经流出的思考继续输出',
      });
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    expect(statusDuringWait).toContain('45');
    expect(reasoningDuringWait).toBe('已经流出的思考');
  });

  it('shows reconnect status without a cap when maxRetries is omitted (unlimited retries)', async () => {
    let statusTextDuringRetry: string | undefined;
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'stream-restart', attempt: 3 });
      statusTextDuringRetry = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant')?.statusText;
      onEvent?.({ type: 'content-delta', delta: '恢复后的回复' });

      return createAgentResponse('恢复后的回复');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    expect(statusTextDuringRetry).toContain('(3)');
    expect(statusTextDuringRetry).not.toContain('undefined');
  });

  it('keeps partial content and shows status on round-retry (length-continue / empty)', async () => {
    let statusDuringContinue: string | undefined;
    let statusDuringEmpty: string | undefined;
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'content-delta', delta: '已输出的片段' });
      onEvent?.({ type: 'round-retry', reason: 'length-continue', attempt: 1 });
      statusDuringContinue = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant')?.statusText;
      onEvent?.({ type: 'round-retry', reason: 'empty', attempt: 2 });
      statusDuringEmpty = (useAgentStore.getState().sessionMessages['session-1'] ?? [])
        .find((message) => message.role === 'assistant')?.statusText;
      onEvent?.({ type: 'content-delta', delta: '续写部分' });

      return createAgentResponse('已输出的片段续写部分');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('解释一下当前实现', '解释一下当前实现', 'ask');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    // round-retry 不清空已输出内容（与 stream-restart 不同）
    expect(visibleMessages[1]?.content).toBe('已输出的片段续写部分');
    expect(statusDuringContinue).toContain('(1)');
    expect(statusDuringEmpty).toContain('(2)');
  });

  it.each([
    { reason: 'limit' as const, rounds: 500, notice: '500 轮工具调用上限' },
    { reason: 'repetition' as const, rounds: 6, notice: '第 6 轮停止调用' },
  ])('shows the $reason notice before the summary without ending the turn', async ({ reason, rounds, notice }) => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'assistant-round-complete', round: rounds, content: '查询数据', hasToolCalls: true });
      onEvent?.({ type: 'tool-rounds-stopped', reason, rounds });
      expect(useAgentStore.getState().isLoading).toBe(true);
      onEvent?.({ type: 'assistant-round-start', round: rounds + 1 });
      onEvent?.({ type: 'assistant-round-complete', round: rounds + 1, content: '分析结论', hasToolCalls: false });
      return createAgentResponse('分析结论');
    });
    useAgentStore.setState({ _agent: createMockAgent({ chat }), _agentModel: 'deepseek-v4-pro' });
    await useAgentStore.getState().sendMessage('分析数据', '分析数据', 'ask');
    const state = useAgentStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.sessionMessages['session-1']?.filter(m => m.role === 'assistant')).toMatchObject([
      { content: '查询数据', isStreaming: false },
      { content: expect.stringContaining(notice), synthetic: true, carryForwardInContext: false },
      { content: '分析结论', isStreaming: false },
    ]);
  });

  it('shows the final truncation notice alongside the partial reply and logs the request limit', async () => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'content-delta', delta: '准备写入 TerrainDemo.cs' });
      onEvent?.({
        type: 'assistant-round-complete', round: 1, content: '准备写入 TerrainDemo.cs', hasToolCalls: false,
        outputTruncation: { reason: 'max_output_tokens', maxOutputTokens: 4000, continuations: 12 },
      });
      return createAgentResponse('准备写入 TerrainDemo.cs');
    });
    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('写入地形脚本', '写入地形脚本', 'ask');

    const state = useAgentStore.getState();
    const assistantMessages = state.sessionMessages['session-1']?.filter((message) => message.role === 'assistant');
    expect(state.isLoading).toBe(false);
    expect(assistantMessages).toMatchObject([
      { content: '准备写入 TerrainDemo.cs', isStreaming: false },
      { content: expect.stringContaining('自动续写已停止'), synthetic: true, carryForwardInContext: false },
    ]);
    expect(assistantMessages?.[0].toolInvocations).toBeUndefined();
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith('write_text_file', expect.objectContaining({
      content: expect.stringContaining('finishReason: max_output_tokens\nmaxOutputTokens: 4000\ncontinuations: 12'),
    })));
  });

  it('stores request-context snapshots on assistant messages when debug mode is enabled', async () => {
    const requestContext = '{\n  "round": 1,\n  "model": "deepseek-v4-pro"\n}';
    const contextSnapshot: IContextSnapshot = {
      round: 1,
      model: 'deepseek-v4-pro',
      messages: [
        { role: 'system', content: 'system prompt', stage: 'stable-prefix', estimatedTokens: 3 },
      ],
      toolNames: [],
      toolsTokenEstimate: 0,
      totalTokens: 3,
      tokensByStage: { 'stable-prefix': 3, 'session-state': 0, conversation: 0 },
      capturedAt: Date.now(),
    };
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'request-context', round: 1, content: requestContext, snapshot: contextSnapshot });
      onEvent?.({ type: 'content-delta', delta: '开始分析' });

      return createAgentResponse('开始分析');
    });

    useAgentStore.setState((state) => ({
      ...state,
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    }));

    await useAgentStore.getState().sendMessage('解释当前上下文', '解释当前上下文', 'ask');

    const latest = useAgentStore.getState()._latestContextSnapshot;
    expect(latest?.sessionId).toBe('session-1');
    expect(latest?.snapshot).toBe(contextSnapshot);
  });

  it('computeContextSnapshot rebuilds the staged context from restored messages without sending', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      sessionMessages: {
        'session-1': [
          { id: 'u1', role: 'user', content: '你好，帮我看看项目', timestamp: 1 },
          { id: 'a1', role: 'assistant', content: '好的，我来看一下。', timestamp: 2 },
        ],
      },
      _latestContextSnapshot: null,
    }));

    await useAgentStore.getState().computeContextSnapshot();

    const rebuilt = useAgentStore.getState()._latestContextSnapshot;
    expect(invokeMock).not.toHaveBeenCalledWith('load_projectgraph_cache', expect.anything());
    expect(rebuilt?.sessionId).toBe('session-1');
    const snapshot = rebuilt?.snapshot;
    expect(snapshot).toBeDefined();
    expect(snapshot!.messages.some((m) => m.stage === 'stable-prefix' && m.role === 'system')).toBe(true);
    expect(snapshot!.messages.some((m) => m.stage === 'conversation' && m.content === '你好，帮我看看项目')).toBe(true);
    expect(snapshot!.messages.some((m) => m.stage === 'conversation' && m.content === '好的，我来看一下。')).toBe(true);
    expect(snapshot!.totalTokens).toBeGreaterThan(0);
    expect(snapshot!.tokensByStage['stable-prefix']).toBeGreaterThan(0);
  });

  it('keeps the known project memory in the context Inspector during a transient read error', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    const readMemory = vi.fn()
      .mockResolvedValueOnce('Keep our local registry pinned.')
      .mockRejectedValueOnce(new Error('file is busy'))
      .mockResolvedValueOnce(null);
    invokeMock.mockImplementation((command, args) => (
      command === 'read_memory_file' ? readMemory() : baseInvoke(command, args)
    ));
    useAgentStore.setState({ workspacePath: '/tmp/inspector-memory-recovery' });
    const rebuild = () => useAgentStore.getState().computeContextSnapshot();
    const hasMemory = () => useAgentStore.getState()._latestContextSnapshot?.snapshot.messages.some(
      (message) => message.content.includes('Keep our local registry pinned.')
    );
    await rebuild();
    expect(hasMemory()).toBe(true);
    await rebuild();
    expect(hasMemory()).toBe(true);
    await rebuild();
    expect(hasMemory()).toBe(false);
  });

  it.each([
    { loaded: true, available: true },
    { loaded: false, available: false },
    { loaded: true, available: false },
  ])('keeps bound roleplay out of the Inspector project memory (loaded: $loaded, available: $available)', async ({ loaded, available }) => {
    const character = { ...createEmptyCharacter(), name: 'Private Fable', interactionMode: 'roleplay' as const };
    const characterState = useCharactersStore.getState();
    const baseInvoke = invokeMock.getMockImplementation()!;
    const readMemory = vi.fn(async () => 'Shared memory fixture');
    useCharactersStore.setState({ loaded, characters: available ? [character] : [] });
    useAgentStore.setState((state) => ({
      workspacePath: '/tmp/roleplay-inspector',
      settings: { ...state.settings, experimentalCharacters: true, agentToolProfile: 'default' },
      _currentMode: 'agent',
      _latestContextSnapshot: null,
      sessions: state.sessions.map((entry) => entry.id === state.activeSessionId
        ? { ...entry, activeCharacterId: character.id } : entry),
      sessionMessages: {
        'session-1': [{ id: 'private-1', role: 'user', content: 'The fable starts here.', timestamp: 1, projectMemoryScope: 'roleplay' }],
      },
    }));
    invokeMock.mockImplementation((command, args) => (
      command === 'read_memory_file' ? readMemory() : baseInvoke(command, args)
    ));

    try {
      await useAgentStore.getState().computeContextSnapshot();
      const report = useAgentStore.getState()._latestContextSnapshot;
      expect(report?.sessionId).toBe('session-1');
      const texts = report?.snapshot.messages.map((message) => message.content).join('\n');
      if (available) expect(texts).toContain('Private Fable');
      expect(texts).toContain('The fable starts here.');
      expect(texts).not.toContain('Shared memory fixture');
      expect(readMemory).not.toHaveBeenCalled();
    } finally {
      invokeMock.mockImplementation(baseInvoke);
      useCharactersStore.setState(characterState);
    }
  });

  it('drops an Inspector snapshot if the active workspace changes during its memory read', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    let finishRead: (result: string) => void = () => {};
    const readMemory = vi.fn(() => new Promise<string>((resolve) => { finishRead = resolve; }));
    invokeMock.mockImplementation((command, args) => (
      command === 'read_memory_file' ? readMemory() : baseInvoke(command, args)
    ));
    useAgentStore.setState({ workspacePath: '/tmp/old-inspector-workspace', _latestContextSnapshot: null });
    const rebuilding = useAgentStore.getState().computeContextSnapshot();
    await vi.waitFor(() => expect(readMemory).toHaveBeenCalledOnce());
    useAgentStore.setState({ workspacePath: '/tmp/new-inspector-workspace' });
    finishRead('Old workspace memory');
    await rebuilding;
    expect(useAgentStore.getState()._latestContextSnapshot).toBeNull();
  });

  it('clears the Inspector when another project opens with the same named session ID', async () => {
    const original = useAgentStore.getState().sessions[0]!;
    useAgentStore.setState({ workspacePath: '/tmp/inspector-first-project', _latestContextSnapshot: null });
    const baseInvoke = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command, args) => command === 'read_memory_file'
      ? Promise.resolve('Only the first project uses this registry.')
      : baseInvoke(command, args));
    await useAgentStore.getState().computeContextSnapshot();
    expect(useAgentStore.getState()._latestContextSnapshot?.snapshot.messages.some((message) =>
      message.content.includes('Only the first project uses this registry.'))).toBe(true);

    loadSessionsMock.mockResolvedValueOnce([original]);
    loadAllProjectMetaMock.mockResolvedValueOnce({ active_session_id: original.id });
    await useAgentStore.getState().openWorkspace('/tmp/inspector-second-project');
    expect(useAgentStore.getState().activeSessionId).toBe(original.id);
    expect(Boolean(useAgentStore.getState()._latestContextSnapshot)).toBe(false);
  });

  it('ignores a pending Inspector snapshot from before reopening the same project', async () => {
    const original = useAgentStore.getState().sessions[0]!;
    const firstWorkspace = '/tmp/inspector-reopen-project';
    const secondWorkspace = '/tmp/inspector-other-project';
    const baseInvoke = invokeMock.getMockImplementation()!;
    let finishRead!: (content: string) => void;
    const readMemory = vi.fn(() => new Promise<string>((resolve) => { finishRead = resolve; }));
    invokeMock.mockImplementation((command, args) => command === 'read_memory_file' ? readMemory() : baseInvoke(command, args));
    useAgentStore.setState({
      workspacePath: firstWorkspace,
      _latestContextSnapshot: null,
      sessionMessages: {
        [original.id]: [{ id: 'previous-user', role: 'user', content: 'Earlier workspace lifetime', timestamp: 2 }],
      },
    });
    const stale = useAgentStore.getState().computeContextSnapshot();
    await vi.waitFor(() => expect(readMemory).toHaveBeenCalledOnce());

    for (const path of [secondWorkspace, firstWorkspace]) {
      loadSessionsMock.mockResolvedValueOnce([original]);
      loadAllProjectMetaMock.mockResolvedValueOnce({ active_session_id: original.id });
      await useAgentStore.getState().openWorkspace(path);
    }
    expect(useAgentStore.getState().workspacePath).toBe(firstWorkspace);
    expect(useAgentStore.getState().activeSessionId).toBe(original.id);
    finishRead('Memory from the earlier workspace lifetime');
    await stale;
    expect(Boolean(useAgentStore.getState()._latestContextSnapshot)).toBe(false);
  });

  it('computeContextSnapshot includes the latest assistant summary even if the live snapshot was captured at request time', async () => {
    const staleSnapshot: IContextSnapshot = {
      round: 2,
      model: 'muse-spark-1.2-contributor',
      messages: [
        { role: 'user', content: '精简一点，参考 canvas', stage: 'conversation', estimatedTokens: 8 },
        { role: 'assistant', content: '', stage: 'conversation', estimatedTokens: 1, toolCallNames: ['app_render'] },
      ],
      toolNames: ['app_render'],
      toolsTokenEstimate: 10,
      totalTokens: 19,
      tokensByStage: { 'stable-prefix': 0, 'session-state': 0, conversation: 19 },
      capturedAt: Date.now(),
    };

    useAgentStore.setState((state) => ({
      ...state,
      // surface 缓存是模块级状态：用独立 workspace 保证本用例从空 surface
      // 起步，验证「按实时消息重建」而不是命中其他用例留下的节点子集。
      workspacePath: '/tmp/codepapr-canvas-inspector',
      sessionMessages: {
        'session-1': [
          { id: 'u1', role: 'user', content: '精简一点，参考 canvas', timestamp: 1 },
          { id: 'a1', role: 'assistant', content: '', timestamp: 2, toolInvocations: [{ id: 'call_1', name: 'app_render', arguments: {}, status: 'success' }] },
          { id: 'a2', role: 'assistant', content: '已按 Canvas 风格精简重做 learning-health-report', timestamp: 3 },
        ],
      },
      _latestContextSnapshot: { sessionId: 'session-1', snapshot: staleSnapshot },
    }));

    await useAgentStore.getState().computeContextSnapshot();

    const rebuilt = useAgentStore.getState()._latestContextSnapshot;
    expect(rebuilt?.snapshot.messages.some((m) => m.content.includes('已按 Canvas 风格精简重做'))).toBe(true);
  });

  it('does not append a synthetic summary for pure agent q-and-a replies', async () => {
    const chat = vi.fn(async () => createAgentResponse('这个项目目前主要是 Vite + React + TypeScript。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore
      .getState()
      .sendMessage('这个项目技术栈是什么', '这个项目技术栈是什么', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(visibleMessages).toHaveLength(2);
    expect(visibleMessages[0]?.role).toBe('user');
    expect(visibleMessages[1]?.role).toBe('assistant');
    expect(visibleMessages[1]?.content).toContain('Vite + React + TypeScript');
    expect(visibleMessages[1]?.synthetic).not.toBe(true);
  });

  it('keeps model metadata on the final assistant bubble', async () => {
    const chat = vi.fn(async () => createAgentResponse('已完成修改。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );
    const assistantMessage = visibleMessages[visibleMessages.length - 1];

    expect(assistantMessage?.synthetic).not.toBe(true);
    expect(assistantMessage?.modelName).toBe('deepseek-v4-pro');
    expect(assistantMessage?.modelTier).toBe('primary');
  });

  it('attributes subagent fast-model cache stats to the fast tier, not primary', async () => {
    const chat = vi.fn(async () => ({
      role: 'assistant' as const,
      content: '已用 explore 子代理调研完成。',
      cacheStats: {
        cacheCreationTokens: 10,
        cacheReadTokens: 20,
        newInputTokens: 5,
        outputTokens: 8,
        calls: 1,
      },
      subagentCacheStatsByTier: {
        fast: {
          cacheCreationTokens: 100,
          cacheReadTokens: 200,
          newInputTokens: 50,
          outputTokens: 30,
          calls: 1,
        },
      },
    }));

    useAgentStore.setState((state) => ({
      ...state,
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    }));

    await useAgentStore.getState().sendMessage('调研项目结构', '调研项目结构', 'agent');

    const stats = useAgentStore.getState().conversationStats;
    // Main agent usage → primary tier
    expect(stats.primary.calls).toBe(1);
    expect(stats.primary.totalOutput).toBe(8);
    expect(stats.primary.totalCacheRead).toBe(20);
    // Subagent (explore) fast-model usage → fast tier (previously misattributed to primary)
    expect(stats.fast.calls).toBe(1);
    expect(stats.fast.totalOutput).toBe(30);
    expect(stats.fast.totalCacheRead).toBe(200);
    // Primary must NOT be inflated by subagent fast usage
    expect(stats.primary.totalOutput).not.toBe(38);
  });

  it('accumulates agent wall-clock runtime into conversation stats per turn', async () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow);
    const chat = vi.fn(async () => {
      // 回合在 3 秒后完成（墙钟口径：用户发送 → 回合结束）
      nowSpy.mockReturnValue(baseNow + 3000);
      return createAgentResponse('已完成。');
    });

    useAgentStore.setState((state) => ({
      ...state,
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    }));

    await useAgentStore.getState().sendMessage('帮我改个函数', '帮我改个函数', 'agent');

    const state = useAgentStore.getState();
    expect(state.conversationStats.runtimeMs).toBe(3000);
    expect(state.sessionConversationStats['session-1']?.runtimeMs).toBe(3000);

    // 第二回合继续累加
    const secondChat = vi.fn(async () => {
      nowSpy.mockReturnValue(baseNow + 5000);
      return createAgentResponse('又完成了。');
    });
    useAgentStore.setState((state2) => ({
      ...state2,
      _agent: createMockAgent({ chat: secondChat }),
      _agentModel: 'deepseek-v4-pro',
    }));
    await useAgentStore.getState().sendMessage('再来一次', '再来一次', 'agent');

    const afterSecond = useAgentStore.getState();
    expect(afterSecond.conversationStats.runtimeMs).toBe(5000);
    expect(afterSecond.sessionConversationStats['session-1']?.runtimeMs).toBe(5000);
    nowSpy.mockRestore();
  });

  it('does not issue an extra fast-model summary request at the end', async () => {
    const chat = vi.fn(async () => createAgentResponse('已完成修改。'));
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'fast-summary-1',
            choices: [
              {
                message: { role: 'assistant', content: '快模型收尾总结' },
                finish_reason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_cache_hit_tokens: 80,
              prompt_cache_miss_tokens: 20,
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        )
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        ...state.settings,
        apiKey: 'sk-test',
        fastModelEnabled: true,
        fastModel: 'deepseek-flash',
      }),
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    }));

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );
    const assistantMessage = visibleMessages[visibleMessages.length - 1];

    expect(fetchMock).not.toHaveBeenCalled();
    expect(assistantMessage?.synthetic).not.toBe(true);
    expect(assistantMessage?.content).toContain('已完成修改');
    expect(assistantMessage?.modelName).toBe('deepseek-v4-pro');
    expect(assistantMessage?.modelTier).toBe('primary');
    // 按 tier 断言（conversationStats 还包含运行时长 runtimeMs，随墙钟变化，
    // 不属于本用例的校验范围）。
    const finalStats = useAgentStore.getState().conversationStats;
    expect(finalStats.primary).toEqual({
      totalCacheRead: 0,
      totalCacheCreation: 0,
      totalInput: 1,
      totalOutput: 1,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 0,
      calls: 1,
      rounds: 1,
    });
    expect(finalStats.fast).toEqual({
      totalCacheRead: 0,
      totalCacheCreation: 0,
      totalInput: 0,
      totalOutput: 0,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 0,
      calls: 0,
      rounds: 0,
    });
    expect(finalStats.mentor).toEqual({
      totalCacheRead: 0,
      totalCacheCreation: 0,
      totalInput: 0,
      totalOutput: 0,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 0,
      calls: 0,
      rounds: 0,
    });
  });

  it('splits internal tool rounds from a single agent chat into separate assistant bubbles', async () => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'content-delta', delta: '先读取 README.md' });
      onEvent?.({ type: 'assistant-round-complete', round: 1, content: '先读取 README.md', hasToolCalls: true });
      onEvent?.({
        type: 'tool-call-start',
        toolCallId: 'tool-1',
        toolName: 'workspace_read_file',
        arguments: { relativePath: 'README.md' },
      });
      onEvent?.({
        type: 'tool-call-end',
        toolCallId: 'tool-1',
        toolName: 'workspace_read_file',
        success: true,
      });
      onEvent?.({ type: 'assistant-round-start', round: 2 });
      onEvent?.({ type: 'content-delta', delta: '已完成修改并整理结果' });
      onEvent?.({
        type: 'assistant-round-complete',
        round: 2,
        content: '已完成修改并整理结果',
      });

      return createAgentResponse('已完成修改并整理结果');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );
    const assistantMessages = visibleMessages.filter(
      (message) => message.role === 'assistant' && !message.synthetic
    );
    const summaryMessage = visibleMessages[visibleMessages.length - 1];

    expect(assistantMessages).toHaveLength(2);
    expect(assistantMessages[0]?.content).toBe('先读取 README.md');
    expect(assistantMessages[0]?.toolInvocations?.[0]?.name).toBe('workspace_read_file');
    expect(assistantMessages[0]?.toolInvocations?.[0]?.status).toBe('success');
    expect(assistantMessages[1]?.content).toBe('已完成修改并整理结果');
    expect(assistantMessages[1]?.toolInvocations).toBeUndefined();
    expect(summaryMessage?.synthetic).not.toBe(true);
    expect(summaryMessage?.content).toBe('已完成修改并整理结果');
  });

  it('keeps the assistant bubble streaming after round-complete when tools still need to run', async () => {
    let releaseTools!: () => void;
    const toolsGate = new Promise<void>((resolve) => {
      releaseTools = resolve;
    });
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({ type: 'content-delta', delta: '先读取 README.md' });
      onEvent?.({
        type: 'assistant-round-complete',
        round: 1,
        content: '先读取 README.md',
        hasToolCalls: true,
      });
      await toolsGate;
      onEvent?.({
        type: 'tool-call-start',
        toolCallId: 'tool-1',
        toolName: 'workspace_read_file',
        arguments: { relativePath: 'README.md' },
      });
      onEvent?.({
        type: 'tool-call-end',
        toolCallId: 'tool-1',
        toolName: 'workspace_read_file',
        success: true,
      });
      onEvent?.({ type: 'assistant-round-start', round: 2 });
      onEvent?.({ type: 'content-delta', delta: '已完成修改并整理结果' });
      onEvent?.({
        type: 'assistant-round-complete',
        round: 2,
        content: '已完成修改并整理结果',
      });
      return createAgentResponse('已完成修改并整理结果');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat }),
      _agentModel: 'deepseek-v4-pro',
    });

    const sendPromise = useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');
    await waitForCondition(() => {
      const messages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      return messages.some(
        (message) =>
          message.role === 'assistant' &&
          message.content.includes('先读取 README.md') &&
          message.isStreaming === true
      );
    }, 40);

    const midTurn = (useAgentStore.getState().sessionMessages['session-1'] ?? []).find(
      (message) => message.role === 'assistant' && message.content.includes('先读取 README.md')
    );
    expect(midTurn?.isStreaming).toBe(true);
    expect(useAgentStore.getState().isLoading).toBe(true);

    releaseTools();
    await sendPromise;

    const finished = (useAgentStore.getState().sessionMessages['session-1'] ?? []).find(
      (message) => message.role === 'assistant' && message.content.includes('先读取 README.md')
    );
    expect(finished?.isStreaming).toBe(false);
    expect(useAgentStore.getState().isLoading).toBe(false);
  });

  it('persists an execution evidence summary as hidden context after the final reply', async () => {
    const logMessages: IMessage[] = [
      {
        id: 'assistant-log-1',
        role: 'assistant',
        content: 'tool calls',
        timestamp: 1,
        toolCalls: [
          {
            id: 'tool-write',
            name: 'workspace_write_file',
            arguments: { relativePath: 'src/App.tsx' },
          },
          {
            id: 'tool-command',
            name: 'workspace_run_command',
            arguments: { command: 'npm', args: ['run', 'test'] },
          },
        ],
      },
      {
        id: 'tool-log-1',
        role: 'tool',
        content: '{}',
        timestamp: 2,
        toolResult: {
          toolCallId: 'tool-write',
          success: true,
          result: {
            path: 'src/App.tsx',
            bytes: 120,
            change: {
              kind: 'updated',
              added: 5,
              deleted: 1,
              beforeLines: 10,
              afterLines: 14,
            },
          },
        },
      },
      {
        id: 'tool-log-2',
        role: 'tool',
        content: '{}',
        timestamp: 3,
        toolResult: {
          toolCallId: 'tool-command',
          success: true,
          result: {
            command: 'npm',
            args: ['run', 'test'],
            status: 0,
            timedOut: false,
          },
        },
      },
    ];
    const chat = vi.fn(async () => createAgentResponse('已完成修改并执行验证。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logMessages }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    const hiddenSummary = sessionMessages.find(
      (message) => message.hidden && message.content.includes('执行证据摘要')
    );

    expect(hiddenSummary?.content).toContain('src/App.tsx');
    expect(hiddenSummary?.content).toContain('npm run test -> 退出码 0');
    expect(hiddenSummary?.carryForwardInContext).toBe(true);
  });

  it('does not append a completion summary while a streamed tool invocation is still running', async () => {
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({
        type: 'tool-call-start',
        toolCallId: 'tool-command',
        toolName: 'workspace_run_command',
        arguments: { command: 'npm', args: ['run', 'test'] },
      });
      onEvent?.({
        type: 'tool-call-progress',
        toolCallId: 'tool-command',
        toolName: 'workspace_run_command',
        arguments: { command: 'npm', args: ['run', 'test'] },
        statusText: '正在验证: npm run test',
        output: 'running...',
      });

      return createAgentResponse('已完成修改，正在继续验证。');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: createExecutedCommandLogs }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );
    const assistantMessages = visibleMessages.filter((message) => message.role === 'assistant');

    expect(assistantMessages).toHaveLength(1);
    expect(assistantMessages[0]?.synthetic).not.toBe(true);
    expect(assistantMessages[0]?.toolInvocations?.[0]?.status).toBe('running');
    expect(assistantMessages[0]?.statusText).toBeUndefined();
  });

  it('does not auto-retry when command validation fails', async () => {
    invokeMock.mockResolvedValue({
      root: '',
      entries: [
        {
          path: 'packages/@codepapr/ui/src/store/agentStore.test.ts',
          name: 'agentStore.test.ts',
          isDir: false,
          bytes: 100,
        },
      ],
      truncated: false,
    });

    const logSequences: IMessage[][] = [
      [
        {
          id: 'assistant-log-1',
          role: 'assistant',
          content: 'tool calls',
          timestamp: 1,
          toolCalls: [
            {
              id: 'tool-patch',
              name: 'workspace_apply_patch',
              arguments: { relativePath: 'packages/@codepapr/ui/src/store/agentStore.ts' },
            },
            {
              id: 'tool-build',
              name: 'workspace_run_command',
              arguments: { command: 'npm', args: ['run', 'build', '--workspace', '@codepapr/ui'] },
            },
          ],
        },
        {
          id: 'tool-log-1',
          role: 'tool',
          content: '{}',
          timestamp: 2,
          toolResult: {
            toolCallId: 'tool-patch',
            success: true,
            result: {
              path: 'packages/@codepapr/ui/src/store/agentStore.ts',
              bytes: 120,
              replacements: 1,
              change: {
                kind: 'updated',
                added: 5,
                deleted: 1,
                beforeLines: 10,
                afterLines: 14,
              },
            },
          },
        },
        {
          id: 'tool-log-2',
          role: 'tool',
          content: '{}',
          timestamp: 3,
          toolResult: {
            toolCallId: 'tool-build',
            success: true,
            result: {
              command: 'npm',
              args: ['run', 'build', '--workspace', '@codepapr/ui'],
              status: 1,
              timedOut: false,
            },
          },
        },
      ],
      [
        {
          id: 'assistant-log-1',
          role: 'assistant',
          content: 'tool calls',
          timestamp: 1,
          toolCalls: [
            {
              id: 'tool-patch',
              name: 'workspace_apply_patch',
              arguments: { relativePath: 'packages/@codepapr/ui/src/store/agentStore.ts' },
            },
            {
              id: 'tool-build',
              name: 'workspace_run_command',
              arguments: { command: 'npm', args: ['run', 'build', '--workspace', '@codepapr/ui'] },
            },
            {
              id: 'tool-test',
              name: 'workspace_run_command',
              arguments: { command: 'npm', args: ['run', 'test', '--workspace', '@codepapr/ui', '--', '--run', 'src/store/agentStore.test.ts'] },
            },
          ],
        },
        {
          id: 'tool-log-1',
          role: 'tool',
          content: '{}',
          timestamp: 2,
          toolResult: {
            toolCallId: 'tool-patch',
            success: true,
            result: {
              path: 'packages/@codepapr/ui/src/store/agentStore.ts',
              bytes: 120,
              replacements: 1,
              change: {
                kind: 'updated',
                added: 5,
                deleted: 1,
                beforeLines: 10,
                afterLines: 14,
              },
            },
          },
        },
        {
          id: 'tool-log-2',
          role: 'tool',
          content: '{}',
          timestamp: 3,
          toolResult: {
            toolCallId: 'tool-build',
            success: true,
            result: {
              command: 'npm',
              args: ['run', 'build', '--workspace', '@codepapr/ui'],
              status: 0,
              timedOut: false,
            },
          },
        },
        {
          id: 'tool-log-3',
          role: 'tool',
          content: '{}',
          timestamp: 4,
          toolResult: {
            toolCallId: 'tool-test',
            success: true,
            result: {
              command: 'npm',
              args: ['run', 'test', '--workspace', '@codepapr/ui', '--', '--run', 'src/store/agentStore.test.ts'],
              status: 0,
              timedOut: false,
            },
          },
        },
      ],
    ];

    let logIndex = 0;
    const chat = vi
      .fn()
      .mockImplementationOnce(async () => createAgentResponse('已完成修改，但构建失败。'))
      .mockImplementationOnce(async () => {
        logIndex = 1;
        return createAgentResponse('已修复构建问题，并重新验证通过。');
      });

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logSequences[logIndex] ?? [] }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );
    const hiddenMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => message.hidden
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(visibleMessages[1]?.content).toContain('构建失败');
    expect(hiddenMessages.some((message) => message.content.includes('系统自愈重试第 1 轮'))).toBe(
      false
    );
  });

  it('does not auto-run project diagnostics as a self-heal gate after changed files', async () => {
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'list_workspace_files') {
        return {
          root: '',
          entries: [
            {
              path: 'package.json',
              name: 'package.json',
              isDir: false,
              bytes: 80,
            },
            {
              path: 'src/App.tsx',
              name: 'App.tsx',
              isDir: false,
              bytes: 120,
            },
            {
              path: 'src/Consumer.tsx',
              name: 'Consumer.tsx',
              isDir: false,
              bytes: 120,
            },
          ],
          truncated: false,
        };
      }

      if (command === 'read_text_file') {
        const relativePath = String(args?.relativePath ?? '');
        if (relativePath === 'package.json') {
          return {
            path: relativePath,
            content: JSON.stringify({
              name: 'codepapr-test',
              scripts: {
                typecheck: 'tsc --noEmit',
              },
            }),
            bytes: 0,
          };
        }

        return {
          path: relativePath,
          content: 'export const value = 1;\n',
          bytes: 0,
        };
      }

      if (command === 'run_workspace_command') {
        return {
          command: 'npm',
          args: ['run', 'typecheck'],
          status: 1,
          stdout: '',
          stderr:
            'src/Consumer.tsx:5:11 - error TS2322: Type string is not assignable to type number',
          timedOut: false,
        };
      }

      throw new Error(`Unexpected invoke call: ${command}`);
    });

    const logMessages: IMessage[] = [
      {
        id: 'assistant-log-1',
        role: 'assistant',
        content: 'tool calls',
        timestamp: 1,
        toolCalls: [
          {
            id: 'tool-write',
            name: 'workspace_write_file',
            arguments: { relativePath: 'src/App.tsx' },
          },
        ],
      },
      {
        id: 'tool-log-1',
        role: 'tool',
        content: '{}',
        timestamp: 2,
        toolResult: {
          toolCallId: 'tool-write',
          success: true,
          result: {
            path: 'src/App.tsx',
            bytes: 120,
            change: {
              kind: 'updated',
              added: 3,
              deleted: 1,
              beforeLines: 10,
              afterLines: 12,
            },
          },
        },
      },
    ];
    const chat = vi
      .fn()
      .mockResolvedValueOnce(createAgentResponse('已完成 App.tsx 修改。'))
      .mockResolvedValueOnce(createAgentResponse('已根据项目诊断修复 Consumer.tsx。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logMessages }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(useAgentStore.getState().projectDiagnosticsReport).toBeNull();
    expect(invokeMock).not.toHaveBeenCalledWith(
      'run_workspace_command',
      expect.objectContaining({
        args: ['run', 'typecheck'],
      })
    );
  });

  it('does not auto-retry a failed background command', async () => {
    const logSequences: IMessage[][] = [
      [
        {
          id: 'assistant-log-1',
          role: 'assistant',
          content: 'tool calls',
          timestamp: 1,
          toolCalls: [
            {
              id: 'tool-bg-fail',
              name: 'workspace_start_background_command',
              arguments: { command: 'python', args: ['main.py'] },
            },
          ],
        },
        {
          id: 'tool-log-1',
          role: 'tool',
          content: '{}',
          timestamp: 2,
          toolResult: {
            toolCallId: 'tool-bg-fail',
            success: false,
            result: {
              command: 'python',
              args: ['main.py'],
              message: '启动后台命令失败: address already in use',
            },
            error: '启动后台命令失败: address already in use',
          },
        },
      ],
      [
        {
          id: 'assistant-log-1',
          role: 'assistant',
          content: 'tool calls',
          timestamp: 1,
          toolCalls: [
            {
              id: 'tool-bg-fail',
              name: 'workspace_start_background_command',
              arguments: { command: 'python', args: ['main.py'] },
            },
            {
              id: 'tool-bg-ok',
              name: 'workspace_start_background_command',
              arguments: { command: 'python', args: ['main.py'] },
            },
          ],
        },
        {
          id: 'tool-log-1',
          role: 'tool',
          content: '{}',
          timestamp: 2,
          toolResult: {
            toolCallId: 'tool-bg-fail',
            success: false,
            result: {
              command: 'python',
              args: ['main.py'],
              message: '启动后台命令失败: address already in use',
            },
            error: '启动后台命令失败: address already in use',
          },
        },
        {
          id: 'tool-log-2',
          role: 'tool',
          content: '{}',
          timestamp: 3,
          toolResult: {
            toolCallId: 'tool-bg-ok',
            success: true,
            result: {
              command: 'python',
              args: ['main.py'],
              pid: 53100,
              started: true,
            },
          },
        },
      ],
    ];

    let logIndex = 0;
    const chat = vi
      .fn()
      .mockImplementationOnce(async () => createAgentResponse('已安装依赖，并尝试在后台启动 python main.py。'))
      .mockImplementationOnce(async () => {
        logIndex = 1;
        return createAgentResponse('已重新启动后台服务，并确认进程已启动。');
      });

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logSequences[logIndex] ?? [] }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续处理后台启动问题', '继续处理后台启动问题', 'agent');

    const visibleMessages = (useAgentStore.getState().sessionMessages['session-1'] ?? []).filter(
      (message) => !message.hidden
    );

    expect(chat).toHaveBeenCalledTimes(1);
    expect(visibleMessages[1]?.content).toContain('已安装依赖');
  });

  it('does not self-heal or rerun diagnostics after an explicit completed reply that already includes successful validation', async () => {
    const logMessages: IMessage[] = [
      {
        id: 'assistant-log-1',
        role: 'assistant',
        content: 'tool calls',
        timestamp: 1,
        toolCalls: [
          {
            id: 'tool-write',
            name: 'workspace_write_file',
            arguments: { relativePath: 'src/App.tsx' },
          },
          {
            id: 'tool-test',
            name: 'workspace_run_command',
            arguments: { command: 'npm', args: ['run', 'test'] },
          },
        ],
      },
      {
        id: 'tool-log-1',
        role: 'tool',
        content: '{}',
        timestamp: 2,
        toolResult: {
          toolCallId: 'tool-write',
          success: true,
          result: {
            path: 'src/App.tsx',
            bytes: 120,
            change: {
              kind: 'updated',
              added: 3,
              deleted: 1,
              beforeLines: 10,
              afterLines: 12,
            },
          },
        },
      },
      {
        id: 'tool-log-2',
        role: 'tool',
        content: '{}',
        timestamp: 3,
        toolResult: {
          toolCallId: 'tool-test',
          success: true,
          result: {
            command: 'npm',
            args: ['run', 'test'],
            status: 0,
            timedOut: false,
            stdout: 'ok',
            stderr: '',
          },
        },
      },
    ];
    const chat = vi
      .fn()
      .mockResolvedValueOnce(createAgentResponse('已完成全部修改，并执行 npm run test 验证通过。'));

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logMessages }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'run_workspace_command')
    ).toBe(false);
  });

  it('does not auto-continue when streamed completion content is present even if the final response payload is empty', async () => {
    const logMessages: IMessage[] = [
      {
        id: 'assistant-log-1',
        role: 'assistant',
        content: 'tool calls',
        timestamp: 1,
        toolCalls: [
          {
            id: 'tool-write',
            name: 'workspace_write_file',
            arguments: { relativePath: 'src/App.tsx' },
          },
          {
            id: 'tool-test',
            name: 'workspace_run_command',
            arguments: { command: 'npm', args: ['run', 'test'] },
          },
        ],
      },
      {
        id: 'tool-log-1',
        role: 'tool',
        content: '{}',
        timestamp: 2,
        toolResult: {
          toolCallId: 'tool-write',
          success: true,
          result: {
            path: 'src/App.tsx',
            bytes: 120,
            change: {
              kind: 'updated',
              added: 3,
              deleted: 1,
              beforeLines: 10,
              afterLines: 12,
            },
          },
        },
      },
      {
        id: 'tool-log-2',
        role: 'tool',
        content: '{}',
        timestamp: 3,
        toolResult: {
          toolCallId: 'tool-test',
          success: true,
          result: {
            command: 'npm',
            args: ['run', 'test'],
            status: 0,
            timedOut: false,
            stdout: 'ok',
            stderr: '',
          },
        },
      },
    ];
    const chat = vi.fn(async (_input: string, onEvent?: (event: IChatStreamEvent) => void) => {
      onEvent?.({
        type: 'content-delta',
        delta: '代码干净。最终检查通过。',
      });

      return createAgentResponse('');
    });

    useAgentStore.setState({
      _agent: createMockAgent({ chat, logMessages: () => logMessages }),
      _agentModel: 'deepseek-v4-pro',
    });

    await useAgentStore.getState().sendMessage('继续执行', '继续执行', 'agent');

    expect(chat).toHaveBeenCalledTimes(1);
    expect(
      (useAgentStore.getState().sessionMessages['session-1'] ?? []).some(
        (message) => message.content.includes('执行证据摘要')
      )
    ).toBe(true);
  });

  describe('worker crash recovery', () => {
    function setCrashRecoveryState(agent: ReturnType<typeof createMockAgent>): void {
      useAgentStore.setState((state) => ({
        ...state,
        isLoading: false,
        _agent: agent,
        _agentModel: 'deepseek-v4-pro',
        _agentPromptKey: null,
        _gitReady: false,
      }));
    }

    it('rebuilds the agent instead of reusing a crashed one', async () => {
      const crashedChat = vi.fn(async () => createAgentResponse('不应被调用'));
      const crashed = createMockAgent({ chat: crashedChat, isCrashed: true });
      const freshChat = vi.fn(async () => createAgentResponse('重建后的回复'));
      const fresh = createMockAgent({ chat: freshChat });
      createAgentMock.mockReturnValue(fresh);
      setCrashRecoveryState(crashed);

      await useAgentStore.getState().sendMessage('继续', '继续', 'agent');

      expect(crashedChat).not.toHaveBeenCalled();
      expect(createAgentMock).toHaveBeenCalledTimes(1);
      expect(freshChat).toHaveBeenCalledTimes(1);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(sessionMessages.some((m) => m.role === 'assistant' && m.content === '重建后的回复')).toBe(true);
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
      expect(useAgentStore.getState()._agent).toBe(fresh);
    });

    it('auto-retries once with a rebuilt agent when the worker crashes mid-turn', async () => {
      const crashingChat = vi.fn(
        async (): Promise<never> => {
          throw new WorkerCrashError('Agent worker crashed: Simulated OOM');
        },
      );
      const crashing = createMockAgent({ chat: crashingChat });
      const retryChat = vi.fn(async () => createAgentResponse('崩溃重试后的回复'));
      const fresh = createMockAgent({ chat: retryChat });
      createAgentMock.mockReturnValue(fresh);
      setCrashRecoveryState(crashing);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(crashingChat).toHaveBeenCalledTimes(1);
      expect(createAgentMock).toHaveBeenCalledTimes(1);
      expect(retryChat).toHaveBeenCalledTimes(1);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(sessionMessages.some((m) => m.role === 'assistant' && m.content === '崩溃重试后的回复')).toBe(true);
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
      expect(useAgentStore.getState()._agent).toBe(fresh);

      // N24 回归：重建 agent 的 initialMessages 不得包含当前回合的用户消息
      // （回合输入经 chat() 注入）——旧实现塞入后上下文中出现两条重复用户消息。
      const rebuiltInitialMessages = createAgentMock.mock.calls[0]?.[3] as
        | Array<{ role: string; content: string }>
        | undefined;
      expect(rebuiltInitialMessages).toBeDefined();
      expect(
        rebuiltInitialMessages!.filter((m) => m.role === 'user' && m.content === '任务')
      ).toHaveLength(0);
    });

    it('retains the tool record without replaying a turn interrupted after tool start', async () => {
      const agent = createMockAgent();
      const crashingChat = vi.spyOn(agent, 'chat').mockImplementation(async (_, onEvent) => {
        onEvent?.({ type: 'tool-call-start', toolCallId: 'tool-1', toolName: 'bash', arguments: {} });
        throw new WorkerCrashError('Agent worker crashed: Simulated exit');
      });
      setCrashRecoveryState(agent);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(crashingChat).toHaveBeenCalledTimes(1);
      expect(createAgentMock).not.toHaveBeenCalled();
      expect(createMainThreadAgentMock).not.toHaveBeenCalled();
      const messages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(messages.some((message) => message.toolInvocations?.some((tool) => tool.id === 'tool-1'))).toBe(true);
      expect(messages.find((message) => message.role === 'error')?.content).toContain('已有工具开始执行');
    });

    it('falls back to the main-thread agent when worker rebuilds keep crashing', async () => {
      const crashingChat = vi.fn(
        async (): Promise<never> => {
          throw new WorkerCrashError('Agent worker crashed: Simulated kill');
        },
      );
      const crashing = createMockAgent({ chat: crashingChat });
      // 每次重建的 Worker 都立即崩溃（3 次重试全败）→ 降级主线程兜底成功。
      createAgentMock.mockImplementation(() => createMockAgent({ chat: crashingChat }));
      const fallbackChat = vi.fn(async () => createAgentResponse('主线程兜底回复'));
      const fallbackAgent = createMockAgent({ chat: fallbackChat });
      createMainThreadAgentMock.mockReturnValue(fallbackAgent);
      setCrashRecoveryState(crashing);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(crashingChat).toHaveBeenCalledTimes(4); // 首次 + 3 次 Worker 重建重试
      expect(createAgentMock).toHaveBeenCalledTimes(3);
      expect(createMainThreadAgentMock).toHaveBeenCalledTimes(1);
      expect(fallbackChat).toHaveBeenCalledTimes(1);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(sessionMessages.some((m) => m.role === 'assistant' && m.content === '主线程兜底回复')).toBe(true);
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
      // 兜底回合结束后清空 _agent：下一条消息重建 Worker 运行时回到常态。
      expect(useAgentStore.getState()._agent).toBeNull();
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('only surfaces an error when even the main-thread fallback fails', async () => {
      const crashingChat = vi.fn(
        async (): Promise<never> => {
          throw new WorkerCrashError('Agent worker crashed: Simulated kill');
        },
      );
      const crashing = createMockAgent({ chat: crashingChat });
      createAgentMock.mockImplementation(() => createMockAgent({ chat: crashingChat }));
      const fallbackChat = vi.fn(
        async (): Promise<never> => {
          throw new Error('provider exploded');
        },
      );
      createMainThreadAgentMock.mockReturnValue(createMockAgent({ chat: fallbackChat }));
      setCrashRecoveryState(crashing);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(createAgentMock).toHaveBeenCalledTimes(3);
      expect(createMainThreadAgentMock).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().isLoading).toBe(false);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      const errorMessages = sessionMessages.filter((m) => m.role === 'error');
      expect(errorMessages).toHaveLength(1);
      // 此时错误已是常规错误（非 Worker 崩溃），不带崩溃前缀。
      expect(errorMessages[0]?.content).toContain('provider exploded');
      expect(errorMessages[0]?.content).not.toContain('Agent Worker 崩溃');
    });

    it('stops the recovery chain immediately on user cancel', async () => {
      const crashingChat = vi.fn(
        async (): Promise<never> => {
          throw new WorkerCrashError('Agent worker crashed: Simulated kill');
        },
      );
      const crashing = createMockAgent({ chat: crashingChat });
      const cancelledChat = vi.fn(
        async (): Promise<never> => {
          throw new DOMException('Session was cancelled', 'AbortError');
        },
      );
      const retryDestroy = vi.fn();
      const retryAgent = createMockAgent({ chat: cancelledChat, isCrashed: false, destroy: retryDestroy });
      createAgentMock.mockReturnValue(retryAgent);
      setCrashRecoveryState(crashing);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      // 首次崩溃重建一次后，重试中的取消立即终止恢复链：不再继续重建。
      expect(createAgentMock).toHaveBeenCalledTimes(1);
      expect(createMainThreadAgentMock).not.toHaveBeenCalled();
      // 取消的回合不会进入 logStore：即使 agent 未崩溃也必须失效（N3），
      // 下一条消息按 sessionMessages 全量重建，避免模型上下文缺被取消回合。
      expect(useAgentStore.getState()._agent).toBeNull();
      expect(retryDestroy).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('drops the agent when a cancel aborts a worker that died mid-turn', async () => {
      // Simulates: worker dies silently mid-turn, cancel times out and marks the
      // agent crashed, the pending chat rejects with AbortError. The store must
      // null _agent so the next message rebuilds instead of reusing the corpse.
      let crashedFlag = false;
      const chat = vi.fn(
        async (): Promise<never> => {
          crashedFlag = true;
          throw new DOMException('Agent was terminated', 'AbortError');
        },
      );
      const crashed = createMockAgent({ chat, isCrashed: () => crashedFlag });
      setCrashRecoveryState(crashed);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(useAgentStore.getState()._agent).toBeNull();
      expect(useAgentStore.getState().isLoading).toBe(false);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
    });

    it('invalidates the agent on a normal user cancel (N3: cancelled turn never enters the logStore)', async () => {
      const chat = vi.fn(
        async (): Promise<never> => {
          throw new DOMException('Session was cancelled', 'AbortError');
        },
      );
      const destroy = vi.fn();
      const healthy = createMockAgent({ chat, isCrashed: false, destroy });
      setCrashRecoveryState(healthy);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      // 取消的回合不会进入 agent 的 logStore：保留旧实例会让下一条消息的
      // 上下文缺少被取消回合（UI 显示但模型看不到），必须失效重建。
      expect(useAgentStore.getState()._agent).toBeNull();
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('keeps the cancelled turn in the rebuilt context base (N3 surface hydration)', async () => {
      const cancelChat = vi.fn(
        async (_input: string, onEvent?: (event: IChatStreamEvent) => void): Promise<never> => {
          onEvent?.({ type: 'content-delta', delta: '被取消的半截回复' });
          throw new DOMException('Session was cancelled', 'AbortError');
        },
      );
      useAgentStore.setState((state) => ({
        ...state,
        workspacePath: '/tmp/codepapr-cancel-context',
        sessions: [
          {
            id: 'session-1',
            name: '任务 1',
            provider: 'deepseek' as const,
            model: 'deepseek-v4-pro',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeSessionId: 'session-1',
        messages: [],
        sessionMessages: { 'session-1': [] },
        isLoading: false,
        loadingSessionId: null,
        _agent: createMockAgent({ chat: cancelChat }),
        _agentModel: 'deepseek-v4-pro',
        _agentPromptKey: null,
        _agentSessionId: 'session-1',
      }));

      await useAgentStore.getState().sendMessage('第一问', '第一问', 'agent');

      // 取消回合已走 N3 失效：下一条消息必然重建 agent。
      expect(useAgentStore.getState()._agent).toBeNull();

      const secondChat = vi.fn(async (_input: string) => createAgentResponse('第二答'));
      createAgentMock.mockClear();
      createAgentMock.mockReturnValue(createMockAgent({ chat: secondChat }));

      await useAgentStore.getState().sendMessage('第二问', '第二问', 'agent');

      // 回归：重建基座来自 surface 水合（persisted surface 是选择权威），
      // 必须含被取消回合的用户消息与部分回复；本回合输入只经 chat(passInput)
      // 注入（N24），不得出现在 initialMessages。
      expect(createAgentMock).toHaveBeenCalled();
      const rebuiltInitialMessages = createAgentMock.mock.calls.at(-1)?.[3] as
        | Array<{ role: string; content?: string }>
        | undefined;
      expect(rebuiltInitialMessages).toBeDefined();
      const contents = rebuiltInitialMessages!.map((message) => message.content ?? '');
      expect(contents).toContain('第一问');
      expect(contents.join('\n')).toContain('被取消的半截回复');
      expect(contents).not.toContain('第二问');
      expect(secondChat.mock.calls[0]?.[0]).toContain('第二问');
    });

    it('starts the agent when the webview stops delivering animation frames', async () => {
      const chat = vi.fn(async () => createAgentResponse('已回复'));
      setCrashRecoveryState(createMockAgent({ chat }));
      const requestAnimationFrame = vi.fn(() => 1);
      vi.stubGlobal('window', { requestAnimationFrame, cancelAnimationFrame: vi.fn() });
      vi.useFakeTimers();
      try {
        const sending = useAgentStore.getState().sendMessage('任务', '任务', 'agent');
        await vi.advanceTimersByTimeAsync(100);
        expect(requestAnimationFrame).toHaveBeenCalled();
        expect(chat).toHaveBeenCalledOnce();
        await sending;
        expect(useAgentStore.getState().messages.at(-1)?.content).toBe('已回复');
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }
    });

    it('idle watchdog cancels a silently stuck turn and surfaces a synthetic notice', async () => {
      // 回归：看门狗强制取消此前完全静默（只有 cancelled 工具芯片），
      // 用户以为回合"凭空停止"。现在必须追加一条不进模型上下文的提示消息。
      let rejectChat: ((error: Error) => void) | undefined;
      const chat = vi.fn(
        () =>
          new Promise<never>((_, reject) => {
            rejectChat = reject;
          }),
      );
      const cancel = vi.fn(() => {
        rejectChat?.(new DOMException('Session was cancelled', 'AbortError'));
      });
      const stuck = createMockAgent({ chat, cancel, isCrashed: false });
      setCrashRecoveryState(stuck);

      vi.useFakeTimers();
      try {
        const sendPromise = useAgentStore.getState().sendMessage('任务', '任务', 'agent');
        // 330s 定时器在用户消息入会话时武装；推进过阈值触发看门狗。
        await vi.advanceTimersByTimeAsync(330_000 + 500);
        await sendPromise;
      } finally {
        vi.useRealTimers();
      }

      expect(cancel).toHaveBeenCalled();
      expect(useAgentStore.getState().isLoading).toBe(false);
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      // 静默取消不再静默：有一条 synthetic 提示，但不是错误消息。
      const notice = sessionMessages.find(
        (message) => message.synthetic === true && message.content.includes('空闲超时')
      );
      expect(notice).toBeDefined();
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
    });

    it('releases the turn after a startup read times out and ignores its late result', async () => {
      let resolveRead!: () => void;
      const stalledRead = new Promise<undefined>(resolve => { resolveRead = () => resolve(undefined); });
      waitForPendingProjectStateSaveMock.mockReturnValueOnce(stalledRead);
      const chat = vi.fn(async (_input: string) => createAgentResponse('重发成功'));
      const agent = createMockAgent({ chat });
      setCrashRecoveryState(agent);
      createAgentMock.mockReturnValue(agent);

      vi.useFakeTimers();
      try {
        const input = '第一次\n\n--- 报告 1.txt ---\nATTACHMENT_FIXTURE';
        const files = [{ name: '报告 1.txt', size: 18 }];
        const firstTurn = useAgentStore.getState().sendMessage(input, '第一次', 'agent', undefined, files);
        await vi.advanceTimersByTimeAsync(330_000);
        expect(useAgentStore.getState().isLoading).toBe(false);
        expect(useAgentStore.getState().messages.at(-1)?.content).toContain('启动代理前等待超时');
        expect(chat).not.toHaveBeenCalled();
        expect(await firstTurn).toBe(true);
        const history = useAgentStore.getState().messages;
        expect(history.find(m => m.role === 'user')).toMatchObject({ content: '第一次', attachedFiles: files });
        expect(buildEffectiveContextMessages(history).map(m => m.content)).toContain(input);
        expect(saveMessageBatchMock.mock.calls.map(call => call[2])).toContainEqual(
          expect.arrayContaining([expect.objectContaining({ content: '第一次', attachedFiles: files, promptContent: input })])
        );

        const secondTurn = useAgentStore.getState().sendMessage(input, '第一次', 'agent', undefined, files);
        resolveRead();
        await vi.advanceTimersByTimeAsync(100);
        await secondTurn;
        expect(chat).toHaveBeenCalledOnce();
        const sentPrompt = chat.mock.calls[0][0];
        expect(sentPrompt).toContain(input);
        expect(sentPrompt).not.toBe(input);
        expect(useAgentStore.getState().messages.filter(m => m.role === 'user').at(-1)?.promptContent)
          .toBe(sentPrompt);
        expect(useAgentStore.getState().messages.at(-1)?.content).toBe('重发成功');
      } finally {
        resolveRead();
        vi.useRealTimers();
      }
    });

    it.each(['session', 'workspace'] as const)('rejects a draft if its %s changes before image staging finishes', async (scope) => {
      const chat = vi.fn(async () => createAgentResponse('Unexpected reply'));
      const agent = createMockAgent({ chat });
      setCrashRecoveryState(agent);
      createAgentMock.mockReturnValue(agent);
      const start = useAgentStore.getState();
      const originalSessionId = start.activeSessionId!;
      const other = { ...start.sessions[0]!, id: 'other-session' };
      useAgentStore.setState((state) => ({
        sessions: [...state.sessions, other],
        sessionMessages: { ...state.sessionMessages, [other.id]: [] },
      }));

      let resolveImage!: (value: { path: string }) => void;
      const image = new Promise<{ path: string }>((resolve) => { resolveImage = resolve; });
      const invoke = invokeMock.getMockImplementation()!;
      let staging = false;
      invokeMock.mockImplementation((command, args) => {
        if (command !== 'save_chat_image') return invoke(command, args);
        staging = true;
        return image;
      });
      const sending = useAgentStore.getState().sendMessage('Original draft', 'Original draft', 'agent', [
        { mediaType: 'image/png', data: 'aW1hZ2U=' },
      ]);
      const completeImage = () => resolveImage({ path: '.CodePapr/chat-images/fixture.png' });
      try {
        await waitForCondition(() => staging);
        expect(staging).toBe(true);
        if (scope === 'workspace') {
          loadSessionsMock.mockResolvedValueOnce([other]);
          loadAllProjectMetaMock.mockResolvedValueOnce({ active_session_id: other.id });
          await useAgentStore.getState().openWorkspace('/tmp/other-workspace');
        } else {
          useAgentStore.getState().selectSession(other.id);
        }
        const beforeImage = useAgentStore.getState();
        expect(beforeImage.activeSessionId).toBe(other.id);
        completeImage();
        await expect(sending).resolves.toBe(false);
        const after = useAgentStore.getState();
        expect(after.activeSessionId).toBe(other.id);
        expect(after.messages).toEqual(beforeImage.messages);
        expect(after.sessionMessages[other.id]).toEqual(beforeImage.sessionMessages[other.id]);
        expect(after.sessionMessages[originalSessionId]).toEqual(beforeImage.sessionMessages[originalSessionId]);
        expect(after.isLoading).toBe(false);
        expect(createAgentMock).not.toHaveBeenCalled();
        expect(chat).not.toHaveBeenCalled();
      } finally {
        completeImage();
        await sending;
        invokeMock.mockImplementation(invoke);
      }
    });

    it('recalls only the bound role’s activity memory without loading shared project memory', async () => {
      const character = { ...createEmptyCharacter(), name: 'Fable Voice', interactionMode: 'roleplay' as const };
      const characterState = useCharactersStore.getState();
      const { useCharacterActivityStore } = await import('./characterActivityStore');
      const { newActivity } = await import('./characterActivityState');
      const activityState = useCharacterActivityStore.getState();
      const memory = (id: string, text: string) => ({ ...newActivity(1), memories: [{
        id, topic: 'Moonlit tower', updatedAt: 1, findings: [{ text, recordedAt: 1, sources: [] }],
      }] });
      useCharacterActivityStore.setState({ loaded: true, activities: {
        [character.id]: memory('tower', 'Found the tower’s original plans.'),
        'other-character': memory('other-tower', 'Other role’s private tower plans.'),
      } });
      const chat = vi.fn(async (_input: string) => createAgentResponse('The tower is silver.'));
      const agent = createMockAgent({ chat });
      setCrashRecoveryState(agent);
      createAgentMock.mockReturnValue(agent);
      const loadCharacters = vi.fn(async () => {
        useCharactersStore.setState({ characters: [character], loaded: true });
      });
      useCharactersStore.setState({ characters: [], activeCharacterId: character.id, loaded: false, loadCharacters });
      const sessionId = useAgentStore.getState().activeSessionId!;
      useAgentStore.setState((state) => ({
        settings: { ...state.settings, experimentalCharacters: true },
        sessions: state.sessions.map((session) => session.id === sessionId
          ? { ...session, activeCharacterId: character.id }
          : session),
        _agent: null,
      }));
      const invoke = invokeMock.getMockImplementation()!;
      const loadProjectMemory = vi.fn(async () => '# Workspace secrets fixture');
      invokeMock.mockImplementation((command, args) => command === 'read_memory_file'
        ? loadProjectMemory()
        : invoke(command, args));

      try {
        await expect(useAgentStore.getState().sendMessage('Remember the tower', undefined, 'agent')).resolves.toBe(true);
        expect(loadCharacters).toHaveBeenCalledOnce();
        const bootstrap = createAgentMock.mock.calls[0]?.[5]?.sessionBootstrapPrompt;
        expect(bootstrap).toContain('Fable Voice');
        expect(bootstrap).toContain('Found the tower’s original plans.');
        expect(bootstrap).not.toContain('Other role’s private tower plans.');
        expect(bootstrap).not.toContain('Workspace secrets fixture');
        expect(chat.mock.calls[0]?.[0]).toContain('Remember the tower');
        const messages = useAgentStore.getState().sessionMessages[sessionId];
        expect(messages).toEqual(expect.arrayContaining([
          expect.objectContaining({ role: 'user', content: 'Remember the tower', projectMemoryScope: 'roleplay' }),
          expect.objectContaining({ role: 'assistant', content: 'The tower is silver.' }),
        ]));
        expect(loadProjectMemory).not.toHaveBeenCalled();
      } finally {
        invokeMock.mockImplementation(invoke);
        useCharactersStore.setState(characterState);
        useCharacterActivityStore.setState(activityState);
      }
    });

    it('keeps a session with a missing bound character out of shared project memory', async () => {
      const characterState = useCharactersStore.getState();
      const sessionId = useAgentStore.getState().activeSessionId!;
      const agent = createMockAgent({ chat: vi.fn(async () => createAgentResponse('The tower is silver.')) });
      setCrashRecoveryState(agent);
      createAgentMock.mockReturnValue(agent);
      useCharactersStore.setState({ loaded: true, characters: [], activeCharacterId: 'deleted-role' });
      useAgentStore.setState((state) => ({
        settings: { ...state.settings, experimentalCharacters: true },
        sessions: state.sessions.map((session) => session.id === sessionId
          ? { ...session, activeCharacterId: 'deleted-role' }
          : session),
        _agent: null,
      }));
      const invoke = invokeMock.getMockImplementation()!;
      const readMemory = vi.fn(async () => 'Shared memory fixture');
      invokeMock.mockImplementation((command, args) => command === 'read_memory_file'
        ? readMemory()
        : invoke(command, args));

      try {
        await expect(useAgentStore.getState().sendMessage('Remember the tower', undefined, 'agent')).resolves.toBe(true);
        expect(createAgentMock.mock.calls[0]?.[5]?.sessionBootstrapPrompt).not.toContain('Shared memory fixture');
        expect(useAgentStore.getState().sessionMessages[sessionId]).toEqual(expect.arrayContaining([
          expect.objectContaining({ role: 'user', content: 'Remember the tower', projectMemoryScope: 'roleplay' }),
        ]));
        expect(readMemory).not.toHaveBeenCalled();
      } finally {
        invokeMock.mockImplementation(invoke);
        useCharactersStore.setState(characterState);
      }
    });

    it('starts a pending turn with its own character after another session is selected', async () => {
      const first = { ...createEmptyCharacter(), name: 'Original Persona', postHistoryInstructions: 'Original note.' };
      const second = { ...createEmptyCharacter(), name: 'Other Persona', postHistoryInstructions: 'Other note.' };
      const characterState = useCharactersStore.getState();
      useCharactersStore.setState({ characters: [first, second], activeCharacterId: first.id });
      const active = useAgentStore.getState().sessions[0]!;
      useAgentStore.setState((state) => ({
        settings: { ...state.settings, experimentalCharacters: true },
        sessions: [
          { ...active, activeCharacterId: first.id },
          { ...active, id: 'other-session', activeCharacterId: second.id },
        ],
        sessionMessages: { ...state.sessionMessages, 'other-session': [] },
        _agent: null,
      }));
      let resolveRead!: () => void;
      const stalledRead = new Promise<undefined>(resolve => { resolveRead = () => resolve(undefined); });
      let startedRead = false;
      waitForPendingProjectStateSaveMock.mockImplementationOnce(() => {
        startedRead = true;
        return stalledRead;
      });
      const chat = vi.fn(async (_input: string) => createAgentResponse('已回复'));
      createAgentMock.mockReturnValue(createMockAgent({ chat }));
      const sending = useAgentStore.getState().sendMessage('任务', '任务', 'agent');
      try {
        await vi.waitFor(() => expect(startedRead).toBe(true));
        useAgentStore.getState().selectSession('other-session');
        expect(useCharactersStore.getState().activeCharacterId).toBe(second.id);
        resolveRead();
        await sending;
        expect(createAgentMock.mock.calls[0]?.[1]).toBe(active.id);
        const bootstrap = createAgentMock.mock.calls[0]?.[5]?.sessionBootstrapPrompt;
        expect(bootstrap).toContain('Original Persona');
        expect(bootstrap).not.toContain('Other Persona');
        expect(chat.mock.calls[0]?.[0]).toContain('Original note.');
        expect(chat.mock.calls[0]?.[0]).not.toContain('Other note.');
      } finally {
        resolveRead();
        await sending;
        useCharactersStore.setState(characterState);
      }
    });

    it('page thaw re-arms the idle watchdog instead of firing on the overdue timer', async () => {
      // 回归：系统睡眠期间 setTimeout 超期，解冻瞬间旧实现让看门狗抢在
      // 排队 tool-request 之前误杀活回合。解冻（visibilitychange）后阈值
      // 从刷新时刻重新计。
      let rejectChat: ((error: Error) => void) | undefined;
      const chat = vi.fn(
        () =>
          new Promise<never>((_, reject) => {
            rejectChat = reject;
          }),
      );
      const cancel = vi.fn(() => {
        rejectChat?.(new DOMException('Session was cancelled', 'AbortError'));
      });
      const stuck = createMockAgent({ chat, cancel, isCrashed: false });
      setCrashRecoveryState(stuck);

      // node 测试环境无 document：桩一个可捕获监听器的最小实现。
      const listeners = new Map<string, () => void>();
      vi.stubGlobal('document', {
        visibilityState: 'visible',
        addEventListener: (type: string, handler: () => void) => {
          listeners.set(type, handler);
        },
        removeEventListener: (type: string) => {
          listeners.delete(type);
        },
      });
      vi.useFakeTimers();
      try {
        const sendPromise = useAgentStore.getState().sendMessage('任务', '任务', 'agent');
        await vi.advanceTimersByTimeAsync(200_000);
        expect(cancel).not.toHaveBeenCalled();
        expect(listeners.has('visibilitychange')).toBe(true);
        listeners.get('visibilitychange')?.();
        // 200s + 200s > 原阈值 330s：未重武装就会误触发；重武装后不应触发。
        await vi.advanceTimersByTimeAsync(200_000);
        expect(cancel).not.toHaveBeenCalled();
        // 距解冻已超过一整段阈值 → 正常触发。
        await vi.advanceTimersByTimeAsync(131_000);
        await sendPromise;
      } finally {
        vi.useRealTimers();
        vi.unstubAllGlobals();
      }

      expect(cancel).toHaveBeenCalledTimes(1);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('agent destroyed mid-turn stops silently: no rebuild, no re-run, no error message', async () => {
      // 用户切会话/新建/改设置导致 agent 被销毁：chat() 以 AgentDestroyedError
      // 拒绝（旧实现是 WorkerCrashError——崩溃恢复链会重建并重跑整个回合，
      // bash/git commit 等非幂等副作用重复执行且用户不可见）。
      const destroyedChat = vi.fn(
        async (): Promise<never> => {
          throw new AgentDestroyedError('Agent was destroyed');
        },
      );
      const destroyed = createMockAgent({ chat: destroyedChat, isCrashed: false });
      createAgentMock.mockClear();
      createMainThreadAgentMock.mockClear();
      setCrashRecoveryState(destroyed);

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(destroyedChat).toHaveBeenCalledTimes(1);
      // 绝不重建/重跑
      expect(createAgentMock).not.toHaveBeenCalled();
      expect(createMainThreadAgentMock).not.toHaveBeenCalled();
      // 静默停止：无错误消息
      const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
      expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });
  });

  describe('idle-sleep prevention', () => {
    it('blocks idle sleep while a turn is in flight and releases it afterwards', async () => {
      const powerCalls: string[] = [];
      invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
        if (command === 'prevent_idle_sleep' || command === 'allow_idle_sleep') {
          powerCalls.push(command);
          return {};
        }
        if (command === 'list_workspace_files') {
          return { root: '', entries: [], truncated: false };
        }
        throw new Error(`Unexpected invoke call: ${command}`);
      });
      const chat = vi.fn(async () => createAgentResponse('已完成'));
      useAgentStore.setState((state) => ({
        ...state,
        isLoading: false,
        _agent: createMockAgent({ chat }),
        _agentModel: 'deepseek-v4-pro',
        _agentPromptKey: null,
        _gitReady: false,
      }));

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(chat).toHaveBeenCalledTimes(1);
      expect(powerCalls).toEqual(['prevent_idle_sleep', 'allow_idle_sleep']);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('releases the sleep block even when the turn errors out', async () => {
      const powerCalls: string[] = [];
      invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
        if (command === 'prevent_idle_sleep' || command === 'allow_idle_sleep') {
          powerCalls.push(command);
          return {};
        }
        if (command === 'list_workspace_files') {
          return { root: '', entries: [], truncated: false };
        }
        throw new Error(`Unexpected invoke call: ${command}`);
      });
      const chat = vi.fn(
        async (): Promise<never> => {
          throw new Error('provider exploded');
        },
      );
      useAgentStore.setState((state) => ({
        ...state,
        isLoading: false,
        _agent: createMockAgent({ chat }),
        _agentModel: 'deepseek-v4-pro',
        _agentPromptKey: null,
        _gitReady: false,
      }));

      await useAgentStore.getState().sendMessage('任务', '任务', 'agent');

      expect(powerCalls).toEqual(['prevent_idle_sleep', 'allow_idle_sleep']);
      expect(useAgentStore.getState().isLoading).toBe(false);
    });

    it('invalidates the agent after a turn error so the next message rebuilds with full context (N3)', async () => {
      invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
        if (command === 'prevent_idle_sleep' || command === 'allow_idle_sleep') {
          return {};
        }
        if (command === 'list_workspace_files') {
          return { root: '', entries: [], truncated: false };
        }
        throw new Error(`Unexpected invoke call: ${command}`);
      });
      const chat = vi.fn(
        async (): Promise<never> => {
          throw new Error('provider exploded');
        },
      );
      const destroy = vi.fn();
      useAgentStore.setState((state) => ({
        ...state,
        isLoading: false,
        _agent: createMockAgent({ chat, destroy }),
        _agentModel: 'deepseek-v4-pro',
        _agentPromptKey: null,
        _agentSessionId: 'session-1',
        _gitReady: false,
      }));

      await useAgentStore.getState().sendMessage('失败的任务', '失败的任务', 'agent');

      const state = useAgentStore.getState();
      expect(state.isLoading).toBe(false);
      // 出错的回合不会进入 agent 的 logStore：必须失效 agent，下一条消息
      // 按 sessionMessages（含错误提示）全量重建，模型才不会丢失失败的用户消息。
      expect(state._agent).toBeNull();
      expect(state._agentSessionId).toBeNull();
      expect(destroy).toHaveBeenCalledTimes(1);
      // 错误消息已入 UI 会话（重建上下文的依据）
      const sessionMessages = state.sessionMessages['session-1'] ?? [];
      expect(sessionMessages.some((m) => m.role === 'error')).toBe(true);
    });
  });
});

describe('_messageCheckpoints', () => {
  it('初始化为空对象', () => {
    useAgentStore.getState().openWorkspace('/tmp/codepapr-reset-test-1');
    expect(useAgentStore.getState()._messageCheckpoints).toEqual({});
  });

  it('clearMessages 只清当前会话的 checkpoints，保留其他会话的锚点', () => {
    useAgentStore.getState().openWorkspace('/tmp/codepapr-reset-test-2');
    const activeSessionId = useAgentStore.getState().activeSessionId ?? 's-current';
    useAgentStore.setState({
      activeSessionId,
      _messageCheckpoints: {
        'msg-1': { sha: 'abc123', sessionId: activeSessionId },
        'msg-2': { sha: 'def456', sessionId: 's-other' },
      },
    });
    useAgentStore.getState().clearMessages();
    // 其他会话的锚点必须保留（resetToMessage 依赖）；当前会话的被清掉。
    expect(useAgentStore.getState()._messageCheckpoints).toEqual({
      'msg-2': { sha: 'def456', sessionId: 's-other' },
    });
  });
});

describe('normalizeSettings', () => {
  it('keeps maxTokens as set by user without artificial clamping', () => {
    const settings = normalizeSettings({
      apiMode: 'deepseek',
      provider: 'deepseek',
      maxTokens: 1_024_000,
    });

    expect(settings.maxTokens).toBe(1_024_000);
  });

  it('defaults maxTokens to 100k for deepseek and 36k for custom/others', () => {
    const deepseekSettings = normalizeSettings({
      apiMode: 'deepseek',
      provider: 'deepseek',
    });
    expect(deepseekSettings.maxTokens).toBe(100_000);

    const customSettings = normalizeSettings({
      apiMode: 'custom',
      provider: 'openai',
    });
    expect(customSettings.maxTokens).toBe(36_000);
  });

  it('defaults mentorMaxTokens to 100k for fresh settings', () => {
    expect(normalizeSettings({}).mentorMaxTokens).toBe(100_000);
  });

  it('migrates the legacy mentorMaxTokens default (10000) to 100k', () => {
    expect(normalizeSettings({ mentorMaxTokens: 10000 }).mentorMaxTokens).toBe(100_000);
  });

  it('keeps explicitly chosen mentorMaxTokens values intact', () => {
    expect(normalizeSettings({ mentorMaxTokens: 20000 }).mentorMaxTokens).toBe(20000);
    expect(normalizeSettings({ mentorMaxTokens: 200_000 }).mentorMaxTokens).toBe(200_000);
  });
});

describe('useAgentStore.setSettings onboarding 回归（N1）', () => {
  it('首次引导保存的 API Key 不被静默丢弃', () => {
    // 模拟 OnboardingPanel.handleSave 的完整调用：modelProfiles 是单一真相，
    // 引导直接更新 primary/fast 槽位 profile；扁平字段与 deepseek 配置都由
    // normalizeSettings 从 profile 派生（N1 回归：key 不被静默丢弃）。
    const before = useAgentStore.getState().settings;
    const nextProfiles = before.modelProfiles.map((p) => {
      if (p.id === before.primaryProfileId) {
        return { ...p, apiKey: 'sk-onboarding', model: 'deepseek-chat' };
      }
      if (p.id === before.fastProfileId) {
        return { ...p, model: 'deepseek-flash' };
      }
      return p;
    });
    useAgentStore.getState().setSettings({ modelProfiles: nextProfiles });

    const settings = useAgentStore.getState().settings;
    expect(settings.deepseek.apiKey).toBe('sk-onboarding');
    expect(settings.deepseek.model).toBe('deepseek-chat');
    expect(settings.deepseek.fastModel).toBe('deepseek-flash');
    expect(settings.apiKey).toBe('sk-onboarding');
    expect(settings.model).toBe('deepseek-chat');
    expect(settings.fastModel).toBe('deepseek-flash');
    expect(getSettingsError(settings)).toBeNull();
  });
});

describe('shouldDeferIdleWatchdog（N6）', () => {
  afterEach(() => {
    cancelExternalAccessRequests();
  });

  it('无权限等待且无在飞工具时返回 false（正常触发恢复）', () => {
    expect(shouldDeferIdleWatchdog(null)).toBe(false);
    expect(shouldDeferIdleWatchdog({ hasInflightToolExecutions: () => false })).toBe(false);
  });

  it('权限确认弹窗等待期间返回 true（无限期等待设计，看门狗不得误杀）', () => {
    const pending = usePermissionStore.getState().requestExternalAccess('/tmp/outside', 'read');
    // afterEach 的 cancelExternalAccessRequests 会以 AbortError 拒绝该请求
    pending.catch(() => undefined);
    expect(shouldDeferIdleWatchdog(null)).toBe(true);
  });

  it('静默长工具在飞时返回 true（工具 IPC 超时兜底，看门狗不得误杀）', () => {
    expect(
      shouldDeferIdleWatchdog({ hasInflightToolExecutions: () => true })
    ).toBe(true);
  });

  it('在飞 chat 请求时返回 true（模型静默由 worker 层负责，看门狗不得误杀）', () => {
    expect(
      shouldDeferIdleWatchdog({ hasInflightChatRequests: () => true })
    ).toBe(true);
    expect(
      shouldDeferIdleWatchdog({ hasInflightChatRequests: () => false })
    ).toBe(false);
  });

  it('在飞 app-agent 请求时返回 true（嵌套子代理结算前不得误杀）', () => {
    expect(
      shouldDeferIdleWatchdog({ hasActiveAppAgentRequests: () => true })
    ).toBe(true);
  });

  it('页面不可见时返回 true（WKWebView 冻结期间看门狗不得误杀）', () => {
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    try {
      expect(shouldDeferIdleWatchdog(null)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('sidecar 隔离运行时页面不可见也不推迟看门狗', () => {
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    try {
      expect(shouldDeferIdleWatchdog({ isolatedFromWebKit: () => true })).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('resetToMessage 撤销（N8）', () => {
  const sessionId = 'session-1';

  function setResetState() {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-undo-test',
      sessions: [
        { id: sessionId, name: '任务 1', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: sessionId,
      messages: [
        { id: 'm1', role: 'user', content: '第一步', timestamp: 1 },
        { id: 'm2', role: 'assistant', content: '回复一', timestamp: 2 },
        { id: 'm3', role: 'user', content: '第二步', timestamp: 3 },
        { id: 'm4', role: 'assistant', content: '回复二', timestamp: 4 },
      ],
      sessionMessages: {
        [sessionId]: [
          { id: 'm1', role: 'user', content: '第一步', timestamp: 1 },
          { id: 'm2', role: 'assistant', content: '回复一', timestamp: 2 },
          { id: 'm3', role: 'user', content: '第二步', timestamp: 3 },
          { id: 'm4', role: 'assistant', content: '回复二', timestamp: 4 },
        ],
      },
      _messageCheckpoints: {
        m1: { sha: 'sha-keep', sessionId },
        m3: { sha: 'sha-reset', sessionId },
      },
      _pendingRestoreUndos: [],
      isLoading: false,
      _agent: null,
      _agentSessionId: null,
    }));
  }

  function confirmedReset(id: string) {
    const state = useAgentStore.getState();
    const targetSha = state._messageCheckpoints[id]?.sha ?? null;
    return state.resetToMessage(id, { sessionId, targetSha, workspaceState: 'reset-preview' });
  }

  function confirmedUndo() {
    const state = useAgentStore.getState();
    const entry = state._pendingRestoreUndos.at(-1);
    return state.undoConversationReset(entry && { entry, workspaceState: 'undo-preview' });
  }

  function topUndo() {
    const stack = useAgentStore.getState()._pendingRestoreUndos;
    return stack[stack.length - 1] ?? null;
  }

  beforeEach(() => {
    invokeMock.mockClear();
    invokeMock.mockImplementation(async (command: string, args?: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (command === 'restore_execute') {
        return {
          ok: true,
          filesRestored: 1,
          filesDeleted: 0,
          backupRef: 'refs/codepapr-backup-before-reset',
          backupSha: 'backup-sha-001',
          error: null,
        };
      }
      if (command === 'restore_undo' || command === 'delete_checkpoint_by_message' || command === 'delete_checkpoints_for_session') {
        return {};
      }
      if (command === 'load_chat_images') {
        const paths = (args as { paths?: string[] } | undefined)?.paths ?? [];
        return {
          images: paths.map((path) => ({ path, mediaType: 'image/png', data: 'RESTORED' })),
        };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });
  });

  it('重置备份撤销信息，undo 恢复消息与 checkpoint 并调用 restore_undo', async () => {
    setResetState();

    const result = await confirmedReset('m3');
    expect(result.ok).toBe(true);

    const pending = topUndo();
    expect(pending).not.toBeNull();
    expect(pending?.sessionId).toBe(sessionId);
    expect(pending?.filesRestored).toBe(true);
    expect(pending?.backupSha).toBe('backup-sha-001');
    expect(pending?.truncatedMessages.map((m) => m.id)).toEqual(['m3', 'm4']);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(useAgentStore.getState()._messageCheckpoints['m3']).toBeUndefined();

    const undoResult = await confirmedUndo();
    expect(undoResult.ok).toBe(true);
    // restore_undo 必须携带重置时的备份 SHA 校验（防 BACKUP_REF 被覆盖后误恢复）
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) =>
          command === 'restore_undo' && payload?.expectedBackupSha === 'backup-sha-001'
      )
    ).toBe(true);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(useAgentStore.getState()._messageCheckpoints['m3']).toEqual({ sha: 'sha-reset', sessionId });
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });

  it('回合运行中拒绝重置（store 层纵深防御）', async () => {
    setResetState();
    useAgentStore.setState({ isLoading: true });

    const result = await confirmedReset('m3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('turn-running');
    }
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
    expect(useAgentStore.getState().sessionMessages[sessionId]).toHaveLength(4);
  });

  it('无 checkpoint 锚点时降级为仅重置对话：截断消息但不调用 restore_execute', async () => {
    setResetState();
    // 模拟空工作区：该消息从未产生 checkpoint 锚点（snapshot_create 返回 null）
    useAgentStore.setState({
      _messageCheckpoints: { m1: { sha: 'sha-keep', sessionId } },
    });

    const result = await confirmedReset('m3');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.codeReset).toBe('none');
      expect(result.filesChanged).toBe(0);
      expect(result.messagesRemoved).toBe(2);
      expect(result.restoredInput).toBe('第二步');
    }
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'restore_execute')
    ).toBe(false);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2']);

    const pending = topUndo();
    expect(pending).not.toBeNull();
    expect(pending?.filesRestored).toBe(false);
    expect(pending?.backupSha).toBeNull();
  });

  it('仅重置对话的撤销：回放消息，不触发任何 git 恢复调用', async () => {
    setResetState();
    useAgentStore.setState({
      _messageCheckpoints: { m1: { sha: 'sha-keep', sessionId } },
    });

    await confirmedReset('m3');

    const undoResult = await confirmedUndo();
    expect(undoResult.ok).toBe(true);
    expect(
      invokeMock.mock.calls.some(
        ([command]) => command === 'restore_undo' || command === 'restore_execute'
      )
    ).toBe(false);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });

  it('有锚点的重置行为不变：仍走 git 回滚并报告 codeReset=git', async () => {
    setResetState();

    const result = await confirmedReset('m3');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.codeReset).toBe('git');
      expect(result.filesChanged).toBe(1);
    }
    expect(
      invokeMock.mock.calls.some(
        ([command, payload]) => command === 'restore_execute' && payload?.targetSha === 'sha-reset'
      )
    ).toBe(true);
  });

  it('重置当前会话不销毁其他会话的 checkpoint 锚点', async () => {
    setResetState();
    // 另一个会话的消息锚点
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        ...state.sessions,
        { id: 'session-2', name: '任务 2', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      _messageCheckpoints: {
        ...state._messageCheckpoints,
        'other-msg': { sha: 'sha-other', sessionId: 'session-2' },
      },
    }));

    await confirmedReset('m3');

    // 其他会话的锚点原样保留（旧实现会连带移除，销毁其他会话的回滚点）
    expect(useAgentStore.getState()._messageCheckpoints['other-msg']).toEqual({
      sha: 'sha-other',
      sessionId: 'session-2',
    });
    // 撤销入口只包含当前会话被截掉的锚点
    const pending = topUndo();
    expect(Object.keys(pending?.removedCheckpoints ?? {})).toEqual(['m3']);
  });

  it('重置和放弃撤销由数据库在写入确认后清理回退点，前端不另发删除请求', async () => {
    setResetState();

    await confirmedReset('m3');
    // 延迟删除：撤销还要靠这些记录恢复锚点，重置时不得删除
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'delete_checkpoint_by_message')
    ).toBe(false);

    useAgentStore.getState().dismissRestoreUndo();
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;
    expect(invokeMock.mock.calls.some(([command]) => command === 'delete_checkpoint_by_message')).toBe(false);
    expect(saveProjectMetaMock).toHaveBeenCalledWith(
      useAgentStore.getState().workspacePath, 'pending_restore_undos', [], expect.stringMatching(/^[a-f0-9]{64}$/),
    );
  });

  it('连续多次重置入栈，可逐级撤销（LIFO），期间不删除任何 timeline 记录', async () => {
    setResetState();

    await confirmedReset('m3');
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'delete_checkpoint_by_message')
    ).toBe(false);

    // 在截断后的会话上再次重置（m1 的锚点仍在）：第二次重置入栈而非覆盖
    await confirmedReset('m1');
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(2);
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'delete_checkpoint_by_message')
    ).toBe(false);

    // 第一次撤销：恢复第二次重置截掉的 m1/m2
    const firstUndo = await confirmedUndo();
    expect(firstUndo.ok).toBe(true);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(1);

    // 第二次撤销：恢复第一次重置截掉的 m3/m4
    const secondUndo = await confirmedUndo();
    expect(secondUndo.ok).toBe(true);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(useAgentStore.getState()._messageCheckpoints['m3']).toEqual({ sha: 'sha-reset', sessionId });
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });

  it('deleteSession 清理该会话的 timeline 记录与内存锚点，并失效撤销入口', async () => {
    setResetState();
    await confirmedReset('m3');
    deleteSessionByIdMock.mockClear();

    useAgentStore.getState().deleteSession(sessionId);
    // The database deletes the session and its checkpoint timeline together.
    expect(deleteSessionByIdMock).toHaveBeenCalledExactlyOnceWith(
      useAgentStore.getState().workspacePath, sessionId, expect.objectContaining({ archived: false }),
    );
    // 内存锚点同步清理
    expect(useAgentStore.getState()._messageCheckpoints['m1']).toBeUndefined();
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });

  it('撤销只回放仍缺失的消息（重置后用户又发送过新消息时不重复）', async () => {
    setResetState();
    await confirmedReset('m3');

    // 重置后用户又发了一条新消息（id 与旧消息不同）
    useAgentStore.setState((state) => ({
      ...state,
      messages: [...(state.sessionMessages[sessionId] ?? []), { id: 'm-new', role: 'user', content: '新消息', timestamp: 5 }],
      sessionMessages: {
        ...state.sessionMessages,
        [sessionId]: [...(state.sessionMessages[sessionId] ?? []), { id: 'm-new', role: 'user', content: '新消息', timestamp: 5 }],
      },
    }));

    const undoResult = await confirmedUndo();
    expect(undoResult.ok).toBe(true);
    expect(useAgentStore.getState().sessionMessages[sessionId]?.map((m) => m.id)).toEqual(['m1', 'm2', 'm-new', 'm3', 'm4']);
  });

  it('dismissRestoreUndo 只清除栈顶条目，栈空后 undo 返回失败', async () => {
    setResetState();
    await confirmedReset('m3');
    await confirmedReset('m1');
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(2);

    // dismiss 栈顶（第二次重置）：只删它的记录，栈中保留第一次重置条目
    useAgentStore.getState().dismissRestoreUndo();
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;
    expect(Object.keys(topUndo()?.removedCheckpoints ?? {})).toEqual(['m3']);
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(1);

    useAgentStore.getState().dismissRestoreUndo();
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);

    const undoResult = await confirmedUndo();
    expect(undoResult.ok).toBe(false);
    expect(undoResult.message).toBe('nothing-to-undo');
  });

  it('dismissRestoreUndo 持久化撤销栈：放弃后重启不再反复弹出撤回提醒', async () => {
    setResetState();
    await confirmedReset('m3');
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(1);
    // 排空重置触发的挂起保存（撤销栈持久化在保存队列中异步执行）。
    await new Promise((resolve) => setTimeout(resolve, 0));
    saveProjectMetaMock.mockClear();

    useAgentStore.getState().dismissRestoreUndo();
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 放弃动作必须把（已缩小的）撤销栈落盘，否则重启后条目重新载入，
    // 已关闭的撤回提醒反复出现。
    const pendingCalls = saveProjectMetaMock.mock.calls.filter(
      ([, key]) => key === 'pending_restore_undos'
    );
    expect(pendingCalls.length).toBeGreaterThan(0);
    expect(pendingCalls[pendingCalls.length - 1][2]).toEqual([]);
  });

  it('撤销栈持久化的图片是落盘引用（无 base64），撤销回放时按路径回填数据', async () => {
    setResetState();
    // m3 携带图片：一张有落盘引用（可持久化），一张无引用（写盘失败场景）
    useAgentStore.setState((state) => ({
      ...state,
      messages: state.messages.map((m) =>
        m.id === 'm3'
          ? {
              ...m,
              images: [
                { mediaType: 'image/png', data: 'AAAA', path: '.CodePapr/chat-images/a.png' },
                { mediaType: 'image/jpeg', data: 'BBBB' },
              ],
            }
          : m
      ),
    }));

    await confirmedReset('m3');
    const pending = topUndo();
    // 栈内条目只保留落盘引用：无引用图片丢弃，有引用的 data 置空
    expect(pending?.truncatedMessages.find((m) => m.id === 'm3')?.images).toEqual([
      { mediaType: 'image/png', data: '', path: '.CodePapr/chat-images/a.png' },
    ]);

    // 持久化进 project_meta 的撤销栈同样不含 base64（栈随元数据落盘）。
    // 落盘走异步保存队列，先排空再断言。
    await new Promise((resolve) => setTimeout(resolve, 0));
    const update = saveMessageBatchMock.mock.calls.at(-1)?.[4] as { value: string };
    expect(update).toBeDefined();
    const persisted = JSON.parse(update.value) as Array<{
      truncatedMessages: Array<{ id: string; images?: Array<{ data: string }> }>;
    }>;
    const persistedM3 = persisted
      .flatMap((entry) => entry.truncatedMessages)
      .find((m) => m.id === 'm3');
    expect(persistedM3?.images?.every((img) => img.data === '')).toBe(true);

    // 撤销：回放的消息从磁盘回填图片数据
    const undoResult = await confirmedUndo();
    expect(undoResult.ok).toBe(true);
    const restored = useAgentStore.getState().sessionMessages[sessionId]?.find((m) => m.id === 'm3');
    expect(restored?.images?.[0]).toEqual({
      mediaType: 'image/png',
      data: 'RESTORED',
      path: '.CodePapr/chat-images/a.png',
    });
  });

  it('deleteSession 清除对应会话的撤销条目', async () => {
    setResetState();
    await confirmedReset('m3');
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(1);

    useAgentStore.getState().deleteSession(sessionId);
    expect(useAgentStore.getState()._pendingRestoreUndos).toHaveLength(0);
  });
});

describe('N11 前置 await 阶段停止', () => {
  function setTwoSessionStateHelper() {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-n11',
      sessions: [
        { id: 's-a', name: 'A', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
      ],
      activeSessionId: 's-a',
      messages: [{ id: 'u-1', role: 'user', content: '前置消息', timestamp: 1 }],
      sessionMessages: {
        's-a': [{ id: 'u-1', role: 'user', content: '前置消息', timestamp: 1 }],
      },
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: null,
      _agentSessionId: null,
      _stopRequestedSeq: 0,
    }));
  }

  it('cancelMessage 无 agent 时生效（复位 loading + 递增停止序号，N11）', () => {
    setTwoSessionStateHelper();

    useAgentStore.getState().cancelMessage();

    const state = useAgentStore.getState();
    expect(state.isLoading).toBe(false);
    expect(state.loadingSessionId).toBeNull();
    expect(state._stopRequestedSeq).toBe(1);
  });

  it('前置 await 完成后回合立即终止（静默停止，无错误消息，N11）', async () => {
    let resumeStartup!: () => void;
    waitForPendingProjectStateSaveMock.mockImplementationOnce(() =>
      new Promise<undefined>(resolve => { resumeStartup = () => resolve(undefined); }));
    invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
      if (command === 'read_text_file') {
        return { path: '.CodePapr/memory.md', content: '', bytes: 0 };
      }
      if (command === 'prevent_idle_sleep' || command === 'allow_idle_sleep') {
        return {};
      }
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });
    setTwoSessionStateHelper();

    useAgentStore.setState({
      isLoading: false, loadingSessionId: null,
      settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false }),
    });
    const sendPromise = useAgentStore.getState().sendMessage('任务', '任务', 'agent');
    await vi.waitFor(() => expect(resumeStartup).toBeDefined());
    expect(useAgentStore.getState().isLoading).toBe(true);

    // 前置 await（会话保存队列）挂起期间点停止：无在飞 agent 请求，只能递增序号
    useAgentStore.getState().cancelMessage();
    expect(useAgentStore.getState().isLoading).toBe(false);
    expect(useAgentStore.getState()._stopRequestedSeq).toBe(1);

    // 挂起的 await 返回后，回合必须立即终止而不是继续创建 agent 执行
    resumeStartup();
    await sendPromise;

    expect(useAgentStore.getState().isLoading).toBe(false);
    const sessionMessages = useAgentStore.getState().sessionMessages['s-a'] ?? [];
    expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);
    // 未创建任何 agent 执行（没有 assistant 回复）
    expect(sessionMessages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });
});

describe('retryLoadSessionMessages（N16）', () => {
  function setN16State(extra: Partial<ReturnType<typeof useAgentStore.getState>> = {}) {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-n16',
      sessions: [
        { id: 's-a', name: 'A', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 's-b', name: 'B', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's-a',
      messages: [],
      sessionMessages: { 's-a': [], 's-b': [] },
      _messageLoadFailedSessions: { 's-a': true },
      isLoading: false,
      _agent: null,
      ...extra,
    }));
  }

  it('重试成功：恢复消息并清除失败标记', async () => {
    setN16State();
    loadSessionMessagesMock.mockResolvedValueOnce(sessionHistory([
      { id: 'm-1', role: 'user', content: '历史消息', timestamp: 1 },
    ]));

    const ok = await useAgentStore.getState().retryLoadSessionMessages();

    expect(ok).toBe(true);
    const state = useAgentStore.getState();
    expect(state._messageLoadFailedSessions['s-a']).toBe(false);
    expect(state.sessionMessages['s-a']?.map((m) => m.id)).toEqual(['m-1']);
    expect(state.messages.map((m) => m.id)).toEqual(['m-1']);
  });

  it('重试失败：保留失败标记（禁止空视图回写覆盖 DB 历史）', async () => {
    setN16State();
    loadSessionMessagesMock.mockRejectedValueOnce(new Error('db locked'));

    const ok = await useAgentStore.getState().retryLoadSessionMessages();

    expect(ok).toBe(false);
    expect(useAgentStore.getState()._messageLoadFailedSessions['s-a']).toBe(true);
  });

  it('未被标记失败时直接返回 true，不触发加载', async () => {
    setN16State({ _messageLoadFailedSessions: {} });
    loadSessionMessagesMock.mockClear();

    const ok = await useAgentStore.getState().retryLoadSessionMessages();

    expect(ok).toBe(true);
    expect(loadSessionMessagesMock).not.toHaveBeenCalled();
  });
});

describe('N22 /compact 防重与进度反馈', () => {
  beforeEach(() => {
    maybeGenerateContextCheckpointMock.mockReset();
    maybeGenerateContextCheckpointMock.mockImplementation(async () => null);
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-n22',
      sessions: [
        { id: 'session-1', name: '任务 1', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: { 'session-1': [] },
      isLoading: false,
      loadingSessionId: null,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _gitReady: false,
    }));
  });

  it('压缩在飞时重复触发只提示进行中，不产生双检查点', async () => {
    let resolveCheckpoint!: (value: unknown) => void;
    maybeGenerateContextCheckpointMock.mockImplementationOnce(
      () =>
        new Promise<unknown>((resolve) => {
          resolveCheckpoint = resolve;
        })
    );

    const first = useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');
    await waitForMacrotask();
    await waitForMacrotask();

    // 压缩在飞期间再次触发：只提示，不再发起新的压缩调用
    await useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');
    expect(maybeGenerateContextCheckpointMock).toHaveBeenCalledTimes(1);

    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    expect(
      sessionMessages.some((m) => m.content.includes('压缩已在进行中'))
    ).toBe(true);
    // 开始压缩的进度提示也存在
    expect(
      sessionMessages.some((m) => m.content.includes('正在压缩上下文'))
    ).toBe(true);

    resolveCheckpoint(null);
    await first;
    expect(useAgentStore.getState().isLoading).toBe(false);
  });

  it('clearing the folded transcript abandons /compact while its memory read is pending', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    let failRead!: (error: Error) => void;
    const pendingRead = new Promise<never>((_resolve, reject) => { failRead = reject; });
    const readMemory = vi.fn(() => pendingRead);
    invokeMock.mockImplementation((command, args) => command === 'read_memory_file' && args?.withRevision === true
      ? readMemory()
      : baseInvoke(command, args));
    const transcript: UIMessage[] = [
      { id: 'folded', role: 'user', content: '请记住这个临时示例', projectMemoryScope: 'project', timestamp: 1 },
      { id: 'retained', role: 'user', content: '保留的对话', projectMemoryScope: 'project', timestamp: 2 },
    ];
    useAgentStore.setState({ messages: transcript, sessionMessages: { 'session-1': transcript } });
    maybeGenerateContextCheckpointMock.mockResolvedValueOnce({
      message: {
        id: 'cancelled-checkpoint', role: 'assistant', content: '已清空对话的摘要', timestamp: 3,
        contextCheckpoint: {
          version: 1, summary: '已清空对话的摘要', sourceMessageCount: 1, sourceChars: 30,
          model: 'local', createdAt: 3, language: 'zh-CN',
        },
      },
      modelTier: 'local', insertIndex: 1,
    });
    let settled = false;
    const compacting = useAgentStore.getState().sendMessage('/compact', '/compact', 'agent')
      .finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(readMemory).toHaveBeenCalledOnce());
      useAgentStore.getState().clearMessages();
      await waitForCondition(() => settled);
      expect(settled).toBe(true);
      expect(useAgentStore.getState().sessionMessages['session-1']).toEqual([]);
    } finally {
      failRead(new Error('Fixture released after clear'));
      await pendingRead.catch(() => undefined);
      await compacting;
      invokeMock.mockImplementation(baseInvoke);
    }
    expect(useAgentStore.getState().sessionMessages['session-1']).toEqual([]);
  });

  it('压缩提示消息落在发起时的会话，切换会话后不串台', async () => {
    let resolveCheckpoint!: (value: unknown) => void;
    maybeGenerateContextCheckpointMock.mockImplementationOnce(
      () =>
        new Promise<unknown>((resolve) => {
          resolveCheckpoint = resolve;
        })
    );
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        { id: 'session-1', name: '任务 1', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 'session-2', name: '任务 2', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      sessionMessages: { ...state.sessionMessages, 'session-2': [] },
    }));

    const first = useAgentStore.getState().sendMessage('/compact', '/compact', 'agent');
    await waitForMacrotask();
    await waitForMacrotask();

    // 压缩 LLM 调用期间用户切到会话 2
    useAgentStore.getState().selectSession('session-2');

    resolveCheckpoint(null);
    await first;

    const s1 = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    const s2 = useAgentStore.getState().sessionMessages['session-2'] ?? [];
    expect(s1.some((m) => m.content.includes('正在压缩上下文'))).toBe(true);
    expect(s1.some((m) => m.content.includes('无需压缩'))).toBe(true);
    // 提示绝不落入会话 2
    expect(s2.some((m) => m.content.includes('压缩'))).toBe(false);
  });
});

describe('useAgentStore.closeWorkspace', () => {
  it('清空 workspacePath 及所有相关状态（含 projectGraphLoading/Phase）', () => {
    useAgentStore.setState({
      workspacePath: '/tmp/codepapr-close-test',
      projectGraphLoading: true,
      projectGraphPhase: { phase: 'reading-files', current: 3, total: 10 },
      sessions: [
        { id: 's1', name: '任务 1', provider: 'deepseek', model: 'deepseek-chat', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's1',
      messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }],
      sessionMessages: { s1: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }] },
      _gitReady: true,
      _checkpointSeq: 5,
    });

    useAgentStore.getState().closeWorkspace();

    const state = useAgentStore.getState();
    expect(state.workspacePath).toBe('');
    expect(state.projectGraphLoading).toBe(false);
    expect(state.projectGraphPhase).toBeNull();
    expect(state.sessions).toEqual([]);
    expect(state.activeSessionId).toBeNull();
    expect(state.messages).toEqual([]);
    expect(state.sessionMessages).toEqual({});
    expect(state._gitReady).toBe(false);
    expect(state._checkpointSeq).toBe(0);
  });

  it('closeWorkspace 清空进程级 UI 状态，避免跨项目把折叠块/Goal/确认框带进新对话', async () => {
    const { startSubagentProgress, getSubagentRuns } = await import(
      '../utils/subagentProgress'
    );
    startSubagentProgress('mentor', '架构评审', undefined, 's1');
    // 在飞条目（complete 帧丢失/未到时）也必须被 closeWorkspace 清掉。
    expect(getSubagentRuns()).toHaveLength(1);

    useGoalStore.getState().setGoalActive(parseGoalCondition('exec:npm test'), '跨项目 goal');
    const mcpPending = useMcpConfirmStore.getState().requestConfirm({
      requestId: 'mcp-old',
      serverId: 'filesystem',
      serverName: 'Filesystem',
      toolName: 'write_file',
      arguments: { path: '/tmp/x' },
    });
    usePreviewStore.getState().openPreviewSession({
      pid: 1,
      url: 'http://localhost:3000',
      title: 'old',
      workspacePath: '/tmp/codepapr-close-test',
    });
    useBrowserViewStore.getState().setPageSession({
      url: 'https://example.com',
      title: 'old-page',
      workspacePath: '/tmp/codepapr-close-test',
      startedAt: 1,
    });
    useBrowserViewStore.getState().openPanel();

    useAgentStore.getState().closeWorkspace();

    expect(getSubagentRuns()).toEqual([]);
    expect(useGoalStore.getState().isGoalActive).toBe(false);
    expect(useMcpConfirmStore.getState().pendingConfirm).toBeNull();
    await expect(mcpPending).resolves.toBe(false);
    expect(usePreviewStore.getState().activePreviewSession).toBeNull();
    expect(useBrowserViewStore.getState().pageSession).toBeNull();
    expect(useBrowserViewStore.getState().panelOpen).toBe(false);
  });

  it('openWorkspace 两步化：切换到新项目后 projectGraphLoading 不卡在 true', async () => {
    // 模拟前一项目正在加载 projectGraph 的状态
    useAgentStore.setState({
      workspacePath: '/tmp/codepapr-old',
      projectGraphLoading: true,
      projectGraphPhase: { phase: 'reading-files', current: 3, total: 10 },
      sessions: [
        { id: 's-old', name: '旧任务', provider: 'deepseek', model: 'deepseek-chat', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's-old',
      messages: [{ id: 'm-old', role: 'user', content: 'hi', timestamp: 1 }],
    });

    await useAgentStore.getState().openWorkspace('/tmp/codepapr-new');

    const state = useAgentStore.getState();
    expect(state.workspacePath).toBe('/tmp/codepapr-new');
    expect(state.projectGraphLoading).toBe(false);
    expect(state.projectGraphPhase).toBeNull();
    expect(state.activeSessionId).toBeNull();
    expect(state.sessions).toEqual([]);
  });

  it('openWorkspace 读前等待该工作区挂起的保存队列（读旧覆新防护）', async () => {
    waitForPendingProjectStateSaveMock.mockClear();
    await useAgentStore.getState().openWorkspace('/tmp/codepapr-flush');

    // 旧实现：新表加载路径不等待挂起的保存队列（legacy loadProjectState
    // 有 wait，迁移时漏掉）——A→B→A 快速切换会读到旧数据并被回写覆盖。
    expect(waitForPendingProjectStateSaveMock).toHaveBeenCalledWith('/tmp/codepapr-flush');
  });

  it('快速切换工作区时旧加载结果不得覆盖新工作区（身份令牌守卫）', async () => {
    let resolveFirst!: (value: ProjectSessionMeta[]) => void;
    loadSessionsMock.mockImplementationOnce(
      () => new Promise<ProjectSessionMeta[]>((resolve) => { resolveFirst = resolve; })
    );

    // A 的加载挂起中切换到 B，B 立即完成
    const openA = useAgentStore.getState().openWorkspace('/tmp/codepapr-race-A');
    await vi.waitFor(() => expect(loadSessionsMock).toHaveBeenCalledWith('/tmp/codepapr-race-A', expect.any(Function)));
    await useAgentStore.getState().openWorkspace('/tmp/codepapr-race-B');
    expect(useAgentStore.getState().workspacePath).toBe('/tmp/codepapr-race-B');

    // A 的加载姗姗来迟：旧实现无条件 set()，会用 A 的空状态覆盖 B 的工作区
    resolveFirst([]);
    await openA;

    expect(useAgentStore.getState().workspacePath).toBe('/tmp/codepapr-race-B');
  });

  it('N12：失效路径打开失败时当前工作区保持原样并向上抛错', async () => {
    loadSessionsMock.mockRejectedValueOnce(new Error('workspace path not found'));

    useAgentStore.setState({
      workspacePath: '/tmp/codepapr-current',
      sessions: [
        { id: 's-a', name: 'A', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's-a',
      messages: [{ id: 'm-a', role: 'user', content: 'hi', timestamp: 1 }],
      sessionMessages: { 's-a': [{ id: 'm-a', role: 'user', content: 'hi', timestamp: 1 }] },
    });

    // 旧实现先 closeWorkspace 再加载：失败后当前工作区被一起关掉、静默落空。
    await expect(
      useAgentStore.getState().openWorkspace('/tmp/codepapr-gone')
    ).rejects.toThrow();

    const state = useAgentStore.getState();
    expect(state.workspacePath).toBe('/tmp/codepapr-current');
    expect(state.activeSessionId).toBe('s-a');
    expect(state.sessions.map((s) => s.id)).toEqual(['s-a']);
    expect(state.messages.map((m) => m.id)).toEqual(['m-a']);
  });
});

describe('sendMessage /goal', () => {
  const __t1 = Date.now();
  it.each([
    { roundLimit: undefined, rounds: 4, summary: '目标达成', status: 'satisfied' },
    { roundLimit: 3, rounds: 3, summary: '已达到迭代轮数上限（3 轮）', status: 'limit_exceeded' },
  ])('reports and persists $status after $rounds rounds even after a long run', async ({ roundLimit, rounds, summary, status }) => {
    // Mock the worker agent to return a simple response
    const mockResponse = {
      role: 'assistant' as const,
      content: '继续修复 bug。',
      cacheStats: {
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        newInputTokens: 1,
        outputTokens: 1,
        calls: 1,
      },
    };
    const chat = vi.fn(async (_prompt: string) => mockResponse);
    const clock = vi.spyOn(Date, 'now');
    let verificationRounds = 0;
    let goalStateOnDisk = '';

    // Mock fetch for verifier LLM calls（verifier 现为只读子代理，走流式 chat）
    const verifierSseBody = [
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{"content":"{\\"verdict\\":\\"SATISFIED\\",\\"evidence\\":\\"Condition met.\\"}"},"finish_reason":null}]}\n\n',
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(new Response(
        verifierSseBody,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      ))
    ));

    invokeMock.mockImplementation(async (command: string, args?: { content?: string }): Promise<Record<string, unknown>> => {
      if (command === 'list_workspace_files') {
        return { root: '', entries: [], truncated: false };
      }
      if (command === 'run_workspace_command') {
        verificationRounds += 1;
        if (verificationRounds === 3) clock.mockReturnValue(Date.now() + 3 * 60 * 60_000);
        const passed = verificationRounds >= 4;
        return {
          command: 'node',
          args: ['test.js'],
          status: passed ? 0 : 1,
          stdout: passed ? '5 passed, 0 failed' : '1 failed',
          stderr: '',
          timedOut: false,
        };
      }
      if (command === 'write_text_file') {
        const content = args?.content ?? '';
        if (content.includes('**Status:** running')) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        goalStateOnDisk = content;
        return { path: '', bytes: 0 };
      }
      if (command === 'load_projectgraph_cache') {
        return null as unknown as Record<string, unknown>;
      }
      if (command === 'read_text_file') {
        return { path: '', content: '', bytes: 0 };
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });

    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        apiKey: 'sk-test',
        fastModelEnabled: true,
        fastModel: 'deepseek-flash',
        lang: 'zh-CN',
        goalMaxIterations: roundLimit,
      }),
      workspacePath: '/tmp/goal-test-workspace',
      // 生产不变式：activeSessionId 必须存在于 sessions（sendMessage 的收尾
      // 写入会跳过已不存在的会话）。
      sessions: [
        { id: 'session-1', name: 'goal', provider: 'deepseek', model: 'deepseek-flash', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: { 'session-1': [] },
      isLoading: false,
      _agent: createMockAgent({ chat, logMessages: [] }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: null,
      _gitReady: false,
    }));

    try {
      await useAgentStore.getState().sendMessage(
        '/goal exec:node test.js',
        '/goal exec:node test.js',
        'agent'
      );
    } finally {
      clock.mockRestore();
    }

    const state = useAgentStore.getState();
    const sessionMessages = state.sessionMessages['session-1'] ?? [];

    expect(chat).toHaveBeenCalledTimes(rounds);

    // There should be NO error messages (red bubbles)
    const errorMessages = sessionMessages.filter((m) => m.role === 'error');
    expect(errorMessages).toHaveLength(0);

    const goalSummary = sessionMessages.find((m) =>
      m.role === 'assistant' && m.content.includes(summary)
    );
    expect(goalSummary).toBeTruthy();
    expect(goalStateOnDisk).toContain(`**Status:** ${status}`);
    expect(goalStateOnDisk).toContain(`**Iteration:** ${rounds}`);
  });

  it('accepts subjective goal (no exec: prefix) and starts the goal loop', async () => {
    // Mock the worker agent
    const mockResponse = {
      role: 'assistant' as const,
      content: '我正在处理这个任务。',
      cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
    };
    const chat = vi.fn(async (_prompt: string) => mockResponse);

    // Mock fetch for verifier LLM calls（verifier 现为只读子代理，走流式 chat）
    const verifierSseBody = [
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{"content":"{\\"verdict\\":\\"SATISFIED\\",\\"evidence\\":\\"Task completed.\\"}"},"finish_reason":null}]}\n\n',
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(new Response(
        verifierSseBody,
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      ))
    ));

    invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
      if (command === 'list_workspace_files') return { root: '', entries: [], truncated: false };
      if (command === 'run_workspace_command') return { command: '', args: [], status: 0, stdout: '', stderr: '', timedOut: false };
      if (command === 'write_text_file') return { path: '', bytes: 0 };
      if (command === 'load_projectgraph_cache') return null as unknown as Record<string, unknown>;
      if (command === 'read_text_file') return { path: '', content: '', bytes: 0 };
      throw new Error(`Unexpected invoke call: ${command}`);
    });

    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: true, fastModel: 'deepseek-flash' }),
      workspacePath: '/tmp/goal-test-workspace',
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: { 'session-1': [] },
      isLoading: false,
      _agent: createMockAgent({ chat, logMessages: [] }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: null,
      _gitReady: false,
    }));

    await useAgentStore.getState().sendMessage(
      '/goal 给我补充足够的真实图片',
      '/goal 给我补充足够的真实图片',
      'agent'
    );

    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    // Should NOT have red error bubbles
    const errorMessages = sessionMessages.filter((m) => m.role === 'error');
    expect(errorMessages).toHaveLength(0);
    // Agent should have been called (goal loop started)
    expect(chat).toHaveBeenCalled();
  });  it('v4 回合末 epoch：checkpoint 提交后保留、agent 就地重建（Goal 循环共用此提交流程）', async () => {
    const chat = vi.fn(async (_prompt: string) => ({
      role: 'assistant' as const,
      content: '完成了。',
      cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
    }));
    maybeGenerateContextCheckpointMock.mockImplementation(async (...args: unknown[]) => {
      if (args[2] === true) return null;
      return {
        message: {
          id: 'turn-cp',
          role: 'assistant',
          content: '',
          synthetic: true,
          hidden: true,
          timestamp: Date.now(),
          contextCheckpoint: {
            version: 4,
            summary: '骨架',
            renderedContent: '骨架内容',
            sourceMessageCount: 2,
            sourceChars: 200,
            generatedAt: Date.now(),
            modelName: 'local-checkpoint',
            modelTier: 'local',
            compactionId: 'turn-cp-cid',
            trigger: 'token-limit',
            skeleton: [{ userId: 'u1', assistantId: null, q: '问题', a: '结论', droppedToolCalls: 1 }],
            tokenStats: { estimatedTokensBefore: 500, estimatedTokensAfter: 100, sourceTokens: 400, checkpointTokens: 60 },
          },
        },
        modelTier: 'local' as const,
        insertIndex: 1,
      };
    });
    const rebuiltAgent = createMockAgent({ chat, logMessages: [] });
    createAgentMock.mockImplementation(() => rebuiltAgent as never);

    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ apiKey: 'sk-test' }),
      workspacePath: '/tmp/codepapr-test',
      sessions: [
        { id: 'session-1', name: 'A', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 'session-1',
      messages: [{ id: 'u1', role: 'user', content: '跑一下测试', timestamp: 1 }],
      sessionMessages: { 'session-1': [{ id: 'u1', role: 'user', content: '跑一下测试', timestamp: 1 }] },
      isLoading: false,
      _agent: createMockAgent({ chat, logMessages: [] }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: null,
      _agentSessionId: 'session-1',
      _gitReady: false,
    }));

    await useAgentStore.getState().sendMessage('跑一下测试', '跑一下测试', 'agent');

    const state = useAgentStore.getState();
    // checkpoint 已提交且未被回滚（await 单事务；旧 void 提交失败会被异步移除，与下一回合竞态）
    expect((state.sessionMessages['session-1'] ?? []).some((m) => m.id === 'turn-cp')).toBe(true);
    // epoch 后 agent 是新实例（不带着旧上下文继续跑）
    expect(state._agent).toBe(rebuiltAgent);
    expect(state._agentSessionId).toBe('session-1');
    expect(maybeGenerateContextCheckpointMock).toHaveBeenCalled();
    // 本 describe 没有 afterEach：手动恢复/清空 createAgent 间谍，避免污染
    // 后续按调用计数断言的用例（ensureAgentForApp）。
    createAgentMock.mockImplementation((...args: never[]) =>
      actualCreateAgentRef.current!.createAgent(...args)
    );
    createAgentMock.mockClear();
  });

  it('v4 Goal 循环压缩是真压缩：force 触发 epoch、checkpoint 提交保留、agent 就地重建', async () => {
    const mockResponse = {
      role: 'assistant' as const,
      content: '继续尝试修复。',
      cacheStats: { cacheCreationTokens: 0, cacheReadTokens: 0, newInputTokens: 1, outputTokens: 1, calls: 1 },
    };
    const chat = vi.fn(async (_prompt: string) => mockResponse);
    // 转义注意：文件里必须是 \\"（运行时还原为 \" 给内层 JSON），
    // 写错一层会让 provider 解析抛错 → verifier 走空完成退避（测试表现为挂起）。
    const verifierSseBody = [
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{"content":"{\\"verdict\\":\\"NOT_MET\\",\\"evidence\\":\\"test still failing\\",\\"progress\\":0.2}"},"finish_reason":null}]}\n\n',
      'data: {"id":"resp-verifier","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
      'data: [DONE]\n\n',
    ].join('');
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve(new Response(verifierSseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))
    ));
    invokeMock.mockImplementation(async (command: string): Promise<Record<string, unknown>> => {
      if (command === 'list_workspace_files') return { root: '', entries: [], truncated: false };
      if (command === 'run_workspace_command') return { command: 'node', args: ['test.js'], status: 1, stdout: '', stderr: 'fail', timedOut: false };
      if (command === 'write_text_file') return { path: '', bytes: 0 };
      if (command === 'load_projectgraph_cache') return null as unknown as Record<string, unknown>;
      if (command === 'read_text_file') return { path: '', content: '', bytes: 0 };
      throw new Error(`Unexpected invoke: ${command}`);
    });

    // GoalRunner 每 5 迭代调一次 onCompaction（force=true）；非 force 返回 null。
    let goalCheckpointEmitted = false;
    maybeGenerateContextCheckpointMock.mockImplementation(async (...args: unknown[]) => {
      if (args[2] !== true || goalCheckpointEmitted) return null;
      goalCheckpointEmitted = true;
      return {
        message: {
          id: 'goal-cp-1',
          role: 'assistant',
          content: '',
          synthetic: true,
          hidden: true,
          timestamp: Date.now(),
          contextCheckpoint: {
            version: 4,
            summary: '骨架',
            renderedContent: '骨架内容',
            sourceMessageCount: 2,
            sourceChars: 200,
            generatedAt: Date.now(),
            modelName: 'local-checkpoint',
            modelTier: 'local',
            compactionId: 'goal-cp-1-cid',
            trigger: 'manual',
            skeleton: [{ userId: 'goal-u', assistantId: null, q: '修复测试', a: '仍未通过', droppedToolCalls: 3 }],
            tokenStats: { estimatedTokensBefore: 500, estimatedTokensAfter: 100, sourceTokens: 400, checkpointTokens: 60 },
          },
        },
        modelTier: 'local' as const,
        insertIndex: 1,
      };
    });
    const rebuiltAgent = createMockAgent({ chat, logMessages: [] });
    createAgentMock.mockImplementation(() => rebuiltAgent as never);

    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        apiKey: 'sk-test',
        fastModelEnabled: true,
        fastModel: 'deepseek-flash',
        goalMaxIterations: 6,
      }),
      workspacePath: '/tmp/goal-test-workspace',
      sessions: [
        { id: 'session-1', name: 'goal', provider: 'deepseek', model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: { 'session-1': [] },
      isLoading: false,
      _agent: createMockAgent({ chat, logMessages: [] }),
      _agentModel: 'deepseek-v4-pro',
      _agentPromptKey: null,
      _agentSessionId: 'session-1',
      _gitReady: false,
    }));

    await useAgentStore.getState().sendMessage(
      '/goal exec:node test.js',
      '/goal exec:node test.js',
      'agent'
    );

    // 1) Goal 路径以 force=true 生成 epoch checkpoint
    expect(goalCheckpointEmitted).toBe(true);
    const sessionMessages = useAgentStore.getState().sessionMessages['session-1'] ?? [];
    // 2) await 单事务提交成功 → checkpoint 未被回滚（旧 void 提交与后续回合竞态）
    expect(sessionMessages.some((m) => m.id === 'goal-cp-1')).toBe(true);
    // 3) epoch 后 agent 就地重建：旧全量 log 不带着继续跑（旧假压缩不重建）
    expect(useAgentStore.getState()._agent).toBe(rebuiltAgent);
    // 循环确实在压缩后继续推进（多轮 worker turn）
    expect(chat.mock.calls.length).toBeGreaterThanOrEqual(6);
    expect(sessionMessages.filter((m) => m.role === 'error')).toHaveLength(0);

    createAgentMock.mockImplementation((...args: never[]) =>
      actualCreateAgentRef.current!.createAgent(...args)
    );
    createAgentMock.mockClear();
  });
});

describe('session lazy loading and LRU cache', () => {
  function createSessionMeta(id: string, createdAt: number) {
    return {
      id,
      name: `任务 ${id}`,
      provider: 'deepseek' as const,
      model: 'deepseek-v4-pro',
      createdAt,
      updatedAt: createdAt,
    };
  }

  function createMessage(id: string, content: string): ProjectMessage {
    return { id, role: 'user', content, timestamp: 1 };
  }

  beforeEach(() => {
    loadSessionsMock.mockClear();
    loadSessionMessagesMock.mockClear();
    loadAllProjectMetaMock.mockClear();
    loadProjectStateMock.mockClear();
    saveProjectStateDirectMock.mockClear();
    saveMessageBatchMock.mockClear();
    saveSessionMock.mockClear();
    saveProjectMetaMock.mockClear();
    loadSessionsMock.mockResolvedValue([]);
    loadSessionMessagesMock.mockResolvedValue(sessionHistory([]));
    loadAllProjectMetaMock.mockResolvedValue({});
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ apiKey: 'sk-test', fastModelEnabled: false }),
      workspacePath: '/tmp/codepapr-lazy-test',
      sessions: [],
      activeSessionId: null,
      messages: [],
      sessionMessages: {},
      sessionMessagesLoading: false,
      conversationStats: createEmptyConversation(),
      sessionConversationStats: {},
      isLoading: false,
      settingsLoaded: true,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _sessionLru: [],
    }));
  });

  it('openWorkspace loads only the active session messages', async () => {
    loadSessionsMock.mockResolvedValue([
      createSessionMeta('s-active', 3),
      createSessionMeta('s-other-1', 2),
      createSessionMeta('s-other-2', 1),
    ]);
    loadAllProjectMetaMock.mockResolvedValue({
      active_session_id: 's-active',
      conversation_stats: createEmptyConversation(),
      session_conversation_stats: {},
    });
    loadSessionMessagesMock.mockResolvedValue(sessionHistory([createMessage('m-1', '活跃会话的消息')]));

    await useAgentStore.getState().openWorkspace('/tmp/codepapr-lazy-test');

    const state = useAgentStore.getState();
    expect(loadSessionMessagesMock).toHaveBeenCalledTimes(1);
    expect(loadSessionMessagesMock).toHaveBeenCalledWith('/tmp/codepapr-lazy-test', 's-active');
    expect(state.activeSessionId).toBe('s-active');
    expect(state.messages.map((m) => m.content)).toEqual(['活跃会话的消息']);
    expect(Object.keys(state.sessionMessages)).toEqual(['s-active']);
    expect(state.sessionMessagesLoading).toBe(false);
    expect(state._sessionLru).toEqual(['s-active', 's-other-1', 's-other-2']);
  });

  it('openWorkspace backfills runtimeMs for legacy session stats', async () => {
    loadSessionsMock.mockResolvedValue([createSessionMeta('s-legacy', 1)]);
    loadAllProjectMetaMock.mockResolvedValue({
      active_session_id: 's-legacy',
      conversation_stats: createEmptyConversation(),
      session_conversation_stats: {
        // 旧数据没有 runtimeMs 字段 → 触发回填
        's-legacy': createEmptyConversation(),
      },
    });
    loadSessionMessagesMock.mockResolvedValue(sessionHistory([]));
    aggregateSessionRuntimeInDbMock.mockResolvedValueOnce({ 's-legacy': 4200 });

    await useAgentStore.getState().openWorkspace('/tmp/codepapr-lazy-test');

    const state = useAgentStore.getState();
    expect(aggregateSessionRuntimeInDbMock).toHaveBeenCalledWith('/tmp/codepapr-lazy-test');
    expect(state.sessionConversationStats['s-legacy']?.runtimeMs).toBe(4200);
    expect(state.conversationStats.runtimeMs).toBe(4200);
  });

  it('openWorkspace keeps live-tracked runtimeMs instead of overwriting it', async () => {
    loadSessionsMock.mockResolvedValue([createSessionMeta('s-live', 1)]);
    loadAllProjectMetaMock.mockResolvedValue({
      active_session_id: 's-live',
      conversation_stats: { ...createEmptyConversation(), runtimeMs: 100 },
      session_conversation_stats: {
        's-live': { ...createEmptyConversation(), runtimeMs: 100 },
      },
    });
    loadSessionMessagesMock.mockResolvedValue(sessionHistory([]));
    aggregateSessionRuntimeInDbMock.mockResolvedValueOnce({ 's-live': 999999 });

    await useAgentStore.getState().openWorkspace('/tmp/codepapr-lazy-test');

    expect(useAgentStore.getState().sessionConversationStats['s-live']?.runtimeMs).toBe(100);
  });

  it('selectSession loads messages on demand and shows a loading state', async () => {
    const deferred: { resolve: ((messages: ProjectMessage[]) => void) | null } = { resolve: null };
    loadSessionMessagesMock.mockImplementation(
      () => new Promise<ProjectMessage[]>((resolve) => { deferred.resolve = resolve; }).then(sessionHistory)
    );
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [createSessionMeta('s-1', 2), createSessionMeta('s-2', 1)],
      activeSessionId: 's-1',
      sessionMessages: { 's-1': [createMessage('m-1', '会话一') as unknown as UIMessage] },
      sessionConversationStats: {
        's-1': createEmptyConversation(),
        's-2': createEmptyConversation(),
      },
      _sessionLru: ['s-1', 's-2'],
    }));

    useAgentStore.getState().selectSession('s-2');

    expect(useAgentStore.getState().activeSessionId).toBe('s-2');
    expect(useAgentStore.getState().sessionMessagesLoading).toBe(true);
    expect(useAgentStore.getState().messages).toEqual([]);

    // 懒加载路径先排空挂起的保存队列（一个微任务后才真正发起 loadSessionMessages），
    // 需等待 mock 被调用后 deferred.resolve 才就位，否则提前调用会被 ?. 跳过。
    await waitForCondition(() => deferred.resolve !== null);
    expect(waitForPendingProjectStateSaveMock).toHaveBeenCalledWith('/tmp/codepapr-lazy-test');
    deferred.resolve?.([createMessage('m-2', '会话二')]);
    await waitForCondition(() => !useAgentStore.getState().sessionMessagesLoading);

    const state = useAgentStore.getState();
    expect(loadSessionMessagesMock).toHaveBeenCalledWith('/tmp/codepapr-lazy-test', 's-2');
    expect(state.messages.map((m) => m.content)).toEqual(['会话二']);
    expect(state.sessionMessages['s-2']?.map((m) => m.content)).toEqual(['会话二']);
    expect(state._sessionLru).toEqual(['s-2', 's-1']);
  });

  it('selectSession uses the in-memory cache without hitting storage', () => {
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [createSessionMeta('s-1', 2), createSessionMeta('s-2', 1)],
      activeSessionId: 's-1',
      sessionMessages: {
        's-1': [],
        's-2': [createMessage('m-2', '缓存的消息') as unknown as UIMessage],
      },
      sessionConversationStats: {
        's-1': createEmptyConversation(),
        's-2': createEmptyConversation(),
      },
      _sessionLru: ['s-1', 's-2'],
    }));

    useAgentStore.getState().selectSession('s-2');

    expect(loadSessionMessagesMock).not.toHaveBeenCalled();
    expect(useAgentStore.getState().messages.map((m) => m.content)).toEqual(['缓存的消息']);
    expect(useAgentStore.getState().sessionMessagesLoading).toBe(false);
  });

  it('evicts the least recently used session when the cache limit is exceeded', async () => {
    const cacheLimit = SESSION_MESSAGE_CACHE_LIMIT;
    const sessionIds = Array.from({ length: cacheLimit }, (_, i) => `s-${i + 1}`);
    const sessionMessages: Record<string, UIMessage[]> = {};
    for (const id of sessionIds) {
      sessionMessages[id] = [createMessage(`m-${id}`, `消息 ${id}`) as unknown as UIMessage];
    }
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        ...sessionIds.map((id, i) => createSessionMeta(id, cacheLimit - i)),
        createSessionMeta('s-new', 0),
      ],
      activeSessionId: 's-1',
      messages: sessionMessages['s-1']!,
      sessionMessages,
      sessionConversationStats: Object.fromEntries(
        [...sessionIds, 's-new'].map((id) => [id, createEmptyConversation()])
      ),
      // s-1 most recently used … s-5 least recently used
      _sessionLru: [...sessionIds],
    }));
    loadSessionMessagesMock.mockResolvedValue(sessionHistory([createMessage('m-new', '新会话的消息')]));

    useAgentStore.getState().selectSession('s-new');
    await waitForCondition(() => !useAgentStore.getState().sessionMessagesLoading);

    const state = useAgentStore.getState();
    const resident = Object.keys(state.sessionMessages);
    expect(resident).toHaveLength(cacheLimit);
    expect(resident).toContain('s-new');
    // LRU tail (s-5) got evicted; the more recently used sessions stay resident
    expect(resident).not.toContain(`s-${cacheLimit}`);
    expect(resident).toContain('s-1');
    // Evicted data is still reloadable from storage
    expect(state._sessionLru[0]).toBe('s-new');
  });

  it('does not apply on-demand load results after the user switched away', async () => {
    const deferred: { resolve: ((messages: ProjectMessage[]) => void) | null } = { resolve: null };
    loadSessionMessagesMock.mockImplementation(
      (_workspace: string, sessionId: string) => {
        if (sessionId === 's-slow') {
          return new Promise<ProjectMessage[]>((resolve) => { deferred.resolve = resolve; }).then(sessionHistory);
        }
        return Promise.resolve(sessionHistory([createMessage('m-fast', '快速会话')]));
      }
    );
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [createSessionMeta('s-slow', 2), createSessionMeta('s-fast', 1)],
      activeSessionId: null,
      sessionMessages: {},
      sessionConversationStats: {
        's-slow': createEmptyConversation(),
        's-fast': createEmptyConversation(),
      },
      _sessionLru: ['s-slow', 's-fast'],
    }));

    useAgentStore.getState().selectSession('s-slow');
    expect(useAgentStore.getState().sessionMessagesLoading).toBe(true);
    // Switch away before the slow load resolves
    useAgentStore.getState().selectSession('s-fast');
    await waitForCondition(() => useAgentStore.getState().messages.length === 1);
    expect(useAgentStore.getState().messages.map((m) => m.content)).toEqual(['快速会话']);

    deferred.resolve?.([createMessage('m-slow', '迟到的消息')]);
    await waitForMacrotask();

    const state = useAgentStore.getState();
    expect(state.activeSessionId).toBe('s-fast');
    expect(state.messages.map((m) => m.content)).toEqual(['快速会话']);
    expect(state.sessionMessages['s-slow']).toBeUndefined();
  });

  it('deleteSession removes the session from the LRU order', () => {
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [createSessionMeta('s-1', 2), createSessionMeta('s-2', 1)],
      activeSessionId: 's-1',
      sessionMessages: { 's-1': [], 's-2': [] },
      sessionConversationStats: {
        's-1': createEmptyConversation(),
        's-2': createEmptyConversation(),
      },
      _sessionLru: ['s-1', 's-2'],
    }));

    useAgentStore.getState().deleteSession('s-2');

    expect(useAgentStore.getState()._sessionLru).toEqual(['s-1']);
    expect(useAgentStore.getState().sessionMessages['s-2']).toBeUndefined();
  });

  it('archiveSession 从侧栏移除会话但不 purge 磁盘内容', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-test',
      sessions: [createSessionMeta('s-1', 2), { ...createSessionMeta('s-2', 1), activeCharacterId: 'archived-role' }],
      archivedSessions: [],
      activeSessionId: 's-1',
      sessionMessages: { 's-1': [], 's-2': [] },
      sessionConversationStats: {
        's-1': createEmptyConversation(),
        's-2': createEmptyConversation(),
      },
      _sessionLru: ['s-1', 's-2'],
    }));
    archiveSessionByIdMock.mockClear();
    saveProjectStateDirectMock.mockClear();
    deleteSessionByIdMock.mockClear();

    useAgentStore.getState().archiveSession('s-2');
    await enqueueProjectStateSaveMock.mock.results.at(-1)!.value;

    const state = useAgentStore.getState();
    expect(state.sessions.map((session) => session.id)).toEqual(['s-1']);
    expect(state.archivedSessions.map((session) => session.id)).toEqual(['s-2']);
    expect(state.archivedSessions[0]?.activeCharacterId).toBe('archived-role');
    expect(state._sessionLru).toEqual(['s-1']);
    expect(state.sessionMessages['s-2']).toBeUndefined();
    expect(archiveSessionByIdMock).toHaveBeenCalledWith('/tmp/codepapr-test', 's-2');
    expect(deleteSessionByIdMock).not.toHaveBeenCalled();
    expect(saveProjectStateDirectMock).toHaveBeenCalledWith(
      '/tmp/codepapr-test',
      expect.objectContaining({
        sessions: [expect.objectContaining({ id: 's-1' })],
      }),
      expect.not.objectContaining({ purgeDeletedContent: true })
    );
  });

  it('restores the native role after an archived list reload and leaves unrelated sessions intact', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-test',
      sessions: [{ ...createSessionMeta('s-1', 2), activeCharacterId: 'local-current' }],
      archivedSessions: [],
      activeSessionId: 's-1',
      sessionMessages: { 's-1': [] },
    }));
    restoreSessionByIdMock.mockClear();
    loadArchivedSessionsMock.mockResolvedValueOnce([{ ...createSessionMeta('s-2', 1), archivedAt: 9, activeCharacterId: 'old-archived' }]);
    loadSessionsMock.mockResolvedValueOnce([
      { ...createSessionMeta('s-1', 2), activeCharacterId: 'stale-other' },
      { ...createSessionMeta('s-2', 1), updatedAt: 10, archivedAt: null, activeCharacterId: 'restored-role' },
    ]);

    await useAgentStore.getState().loadArchivedSessions();
    expect(useAgentStore.getState().archivedSessions[0]?.activeCharacterId).toBe('old-archived');
    await useAgentStore.getState().restoreArchivedSession('s-2');

    const state = useAgentStore.getState();
    expect(restoreSessionByIdMock).toHaveBeenCalledWith('/tmp/codepapr-test', 's-2');
    expect(state.sessions.map((session) => session.id)).toEqual(['s-2', 's-1']);
    expect(state.archivedSessions).toEqual([]);
    expect(state.sessions.find((session) => session.id === 's-2')?.archivedAt ?? null).toBeNull();
    expect(state.sessions.map((session) => session.activeCharacterId)).toEqual(['restored-role', 'local-current']);
    expect(saveProjectStateDirectMock).not.toHaveBeenCalled();
  });

  it('honors explicit null in normalized role lists and uses legacy metadata only for omitted fields', async () => {
    loadSessionsMock.mockResolvedValueOnce([
      { ...createSessionMeta('s-1', 1), activeCharacterId: null },
      createSessionMeta('s-2', 2),
    ]);
    loadAllProjectMetaMock.mockResolvedValue({
      active_session_id: 's-1',
      session_active_characters: { 's-1': 'stale-active', 's-2': 'legacy-active', 's-3': 'stale-archive', 's-4': 'legacy-archive' },
    });
    await useAgentStore.getState().openWorkspace('/tmp/role-metadata');
    expect(useAgentStore.getState().sessions.map((session) => session.activeCharacterId)).toEqual([null, 'legacy-active']);
    expect(saveProjectMetaMock.mock.calls.map(([, key]) => key)).not.toContain('session_active_characters');

    loadArchivedSessionsMock.mockResolvedValueOnce([
      { ...createSessionMeta('s-3', 4), activeCharacterId: null, archivedAt: 9 },
      { ...createSessionMeta('s-4', 3), archivedAt: 8 },
    ]);
    await useAgentStore.getState().loadArchivedSessions();
    expect(useAgentStore.getState().archivedSessions.map((session) => session.activeCharacterId)).toEqual([null, 'legacy-archive']);
  });

  it('does not publish archived results or restored rows after a workspace change', async () => {
    useAgentStore.setState({ workspacePath: '/tmp/original-archive', archivedSessions: [] });
    let settleList!: (value: ProjectSessionMeta[]) => void;
    let settleRestore!: () => void;
    loadArchivedSessionsMock.mockClear();
    restoreSessionByIdMock.mockClear();
    loadArchivedSessionsMock.mockImplementationOnce(() => new Promise((resolve) => { settleList = resolve; }));
    restoreSessionByIdMock.mockImplementationOnce(() => new Promise((resolve) => { settleRestore = () => resolve(undefined); }));

    const archived = useAgentStore.getState().loadArchivedSessions();
    const restored = useAgentStore.getState().restoreArchivedSession('shared-id');
    await vi.waitFor(() => {
      expect(loadArchivedSessionsMock).toHaveBeenCalledOnce();
      expect(restoreSessionByIdMock).toHaveBeenCalledOnce();
    });
    useAgentStore.getState().setWorkspacePath('/tmp/current-archive');
    useAgentStore.setState({
      sessions: [{ ...createSessionMeta('shared-id', 4), activeCharacterId: 'current-active' }],
      archivedSessions: [{ ...createSessionMeta('other', 5), activeCharacterId: 'current-archive' }],
    });
    settleList([{ ...createSessionMeta('shared-id', 1), activeCharacterId: 'other-workspace' }]);
    settleRestore();
    await Promise.all([archived, restored]);
    expect(useAgentStore.getState().sessions[0]?.activeCharacterId).toBe('current-active');
    expect(useAgentStore.getState().archivedSessions[0]?.activeCharacterId).toBe('current-archive');
    expect(loadSessionsMock).not.toHaveBeenCalled();
  });

  it('deleteArchivedSession 直接 purge 归档会话', () => {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-test',
      sessions: [createSessionMeta('s-1', 2)],
      archivedSessions: [{ ...createSessionMeta('s-2', 1), archivedAt: 9 }],
      activeSessionId: 's-1',
    }));
    deleteSessionByIdMock.mockClear();

    useAgentStore.getState().deleteArchivedSession('s-2');

    expect(deleteSessionByIdMock).toHaveBeenCalledWith(
      '/tmp/codepapr-test', 's-2', expect.objectContaining({ archived: true }),
    );
    expect(useAgentStore.getState().archivedSessions).toEqual([]);
    expect(useAgentStore.getState().sessions.map((session) => session.id)).toEqual(['s-1']);
  });
});

describe('per-session execution and input state', () => {
  function setTwoSessionState(extra: Partial<ReturnType<typeof useAgentStore.getState>> = {}) {
    useAgentStore.setState((state) => ({
      ...state,
      workspacePath: '/tmp/codepapr-align',
      sessions: [
        { id: 's-a', name: 'A', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 's-b', name: 'B', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: 's-a',
      messages: [],
      sessionMessages: { 's-a': [], 's-b': [] },
      sessionConversationStats: {
        's-a': createEmptyConversation(),
        's-b': createEmptyConversation(),
      },
      conversationStats: createEmptyConversation(),
      isLoading: false,
      loadingSessionId: null,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _sessionInputState: {},
      _sessionLru: ['s-a', 's-b'],
      ...extra,
    }));
  }

  it('selectSession keeps the agent handle while the leaving session is still loading', () => {
    const agent = createMockAgent();
    setTwoSessionState({
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
      _agentModel: 'deepseek-v4-pro',
    });

    useAgentStore.getState().selectSession('s-b');

    const state = useAgentStore.getState();
    expect(state.activeSessionId).toBe('s-b');
    expect(state._agent).toBe(agent);
    expect(state._agentSessionId).toBe('s-a');
    expect(state.isLoading).toBe(true);
    expect(state.loadingSessionId).toBe('s-a');
  });

  it('selectSession 连续切换两次会话不杀死运行中回合（N7）', () => {
    const destroy = vi.fn();
    const agent = createMockAgent({ destroy });
    setTwoSessionState({
      sessions: [
        { id: 's-a', name: 'A', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 2, updatedAt: 2 },
        { id: 's-b', name: 'B', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
        { id: 's-c', name: 'C', provider: 'deepseek' as const, model: 'deepseek-v4-pro', createdAt: 1, updatedAt: 1 },
      ],
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
      _agentModel: 'deepseek-v4-pro',
    });

    // A 运行 → 切 B（保留）
    useAgentStore.getState().selectSession('s-b');
    expect(useAgentStore.getState()._agent).toBe(agent);
    expect(destroy).not.toHaveBeenCalled();

    // B → 切 C：旧实现把「既非当前也非目标」的 A 当无关会话销毁，
    // A 的回合被静默终止——必须继续保留。
    useAgentStore.getState().selectSession('s-c');
    expect(useAgentStore.getState()._agent).toBe(agent);
    expect(useAgentStore.getState()._agentSessionId).toBe('s-a');
    expect(destroy).not.toHaveBeenCalled();
    expect(useAgentStore.getState().isLoading).toBe(true);
    expect(useAgentStore.getState().loadingSessionId).toBe('s-a');
  });

  it('newSession 不静默杀掉运行中回合（N7）', () => {
    const destroy = vi.fn();
    const agent = createMockAgent({ destroy });
    setTwoSessionState({
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
      _agentModel: 'deepseek-v4-pro',
    });

    useAgentStore.getState().newSession();

    const state = useAgentStore.getState();
    expect(state._agent).toBe(agent);
    expect(state._agentSessionId).toBe('s-a');
    expect(state.isLoading).toBe(true);
    expect(state.loadingSessionId).toBe('s-a');
    expect(destroy).not.toHaveBeenCalled();
  });

  it('selectSession drops the agent when idle', () => {
    const agent = createMockAgent();
    setTwoSessionState({ _agent: agent, _agentSessionId: 's-a', _agentModel: 'deepseek-v4-pro' });

    useAgentStore.getState().selectSession('s-b');

    expect(useAgentStore.getState()._agent).toBeNull();
    expect(useAgentStore.getState()._agentSessionId).toBeNull();
  });

  it('cancelMessage finalizes the loading session even if it is not the active one', () => {
    const cancelSession = vi.fn();
    const destroy = vi.fn();
    const agent = createMockAgent({ cancel: cancelSession, cancelSession, destroy });
    setTwoSessionState({
      activeSessionId: 's-b',
      messages: [{ id: 'b-msg', role: 'user', content: 'B 的消息', timestamp: 1 }],
      sessionMessages: {
        's-a': [
          {
            id: 'a-stream',
            role: 'assistant',
            content: '流式中',
            timestamp: 1,
            isStreaming: true,
            toolInvocations: [
              { id: 'c1', name: 'bash', arguments: {}, status: 'running', statusText: '运行中' },
              { id: 'c2', name: 'read', arguments: {}, status: 'success' },
            ],
          },
        ],
        's-b': [{ id: 'b-msg', role: 'user', content: 'B 的消息', timestamp: 1 }],
      },
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
    });

    useAgentStore.getState().cancelMessage();

    const state = useAgentStore.getState();
    // 停止按钮走 cancelSession（不连带取消 app-agent）
    expect(cancelSession).toHaveBeenCalledTimes(1);
    expect(state.isLoading).toBe(false);
    expect(state.loadingSessionId).toBeNull();
    const cancelled = state.sessionMessages['s-a']?.[0];
    expect(cancelled?.isStreaming).toBe(false);
    // N10 回归：取消后执行中的工具必须标记为已取消（晚到的 end 事件被丢弃，
    // 不清理的话琥珀色脉冲点永远常亮），已完成的工具不受影响。
    expect(cancelled?.toolInvocations?.[0]?.status).toBe('cancelled');
    expect(cancelled?.toolInvocations?.[0]?.statusText).toBeUndefined();
    expect(cancelled?.toolInvocations?.[1]?.status).toBe('success');
    // 当前查看会话（s-b）的消息镜像不受影响
    expect(state.messages.map((m) => m.id)).toEqual(['b-msg']);
    // N3 回归：取消的回合不会进入 agent 的 logStore，必须同步失效 agent，
    // 下一条消息按 sessionMessages 全量重建，否则模型上下文缺被取消回合。
    expect(state._agent).toBeNull();
    expect(state._agentSessionId).toBeNull();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('cancelMessage aborts an active goal loop (N5)', () => {
    const cancelSession = vi.fn();
    const agent = createMockAgent({ cancelSession });
    setTwoSessionState({
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
    });
    useGoalStore.getState().setGoalActive(parseGoalCondition('exec:npm test'), '跑通测试');

    useAgentStore.getState().cancelMessage();

    // N5：goal 验证阶段没有在飞 agent 请求（120s 命令 + verifier），
    // 停止按钮必须设置 aborted 标志让 GoalRunner 在验证步骤之间感知中断。
    expect(useGoalStore.getState().isAborted()).toBe(true);

    useGoalStore.getState().clearGoal();
  });

  it('deleteSession cancels a running session and clears its loading/input state', () => {
    const cancel = vi.fn();
    // 真实 WorkerBackedAgent.destroy() 内部先调 cancel() 再回收 worker；
    // deleteSession 现在走 destroy()（只 cancel 会泄漏 worker）。
    const destroy = vi.fn(() => cancel());
    const agent = createMockAgent({ cancel, destroy });
    setTwoSessionState({
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
      _sessionInputState: {
        's-a': { mode: 'ask', draft: '草稿 A', images: [], files: [] },
        's-b': { mode: 'agent', draft: '草稿 B', images: [], files: [] },
      },
    });

    useAgentStore.getState().deleteSession('s-a');

    const state = useAgentStore.getState();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(state.isLoading).toBe(false);
    expect(state.loadingSessionId).toBeNull();
    expect(state._agent).toBeNull();
    expect(state._agentSessionId).toBeNull();
    expect(state._sessionInputState['s-a']).toBeUndefined();
    expect(state._sessionInputState['s-b']?.draft).toBe('草稿 B');
  });

  it('archiveSession cancels a running session without deleting checkpoints', () => {
    const cancel = vi.fn();
    const destroy = vi.fn(() => cancel());
    const agent = createMockAgent({ cancel, destroy });
    setTwoSessionState({
      isLoading: true,
      loadingSessionId: 's-a',
      _agent: agent,
      _agentSessionId: 's-a',
    });
    invokeMock.mockClear();

    useAgentStore.getState().archiveSession('s-a');

    const archivedState = useAgentStore.getState();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(archivedState.isLoading).toBe(false);
    expect(archivedState.sessions.map((session) => session.id)).toEqual(['s-b']);
    expect(archivedState.archivedSessions.map((session) => session.id)).toEqual(['s-a']);
    expect(
      invokeMock.mock.calls.some(([command]) => command === 'delete_checkpoints_for_session')
    ).toBe(false);
  });

  it('setSessionInputState stores input state per session', () => {
    setTwoSessionState();

    useAgentStore.getState().setSessionInputState('s-a', { mode: 'plan', draft: '计划', images: [], files: [] });
    useAgentStore.getState().setSessionInputState('s-b', { mode: 'ask', draft: '问题', images: [], files: [] });

    const state = useAgentStore.getState();
    expect(state._sessionInputState['s-a']).toEqual({ mode: 'plan', draft: '计划', images: [], files: [] });
    expect(state._sessionInputState['s-b']).toEqual({ mode: 'ask', draft: '问题', images: [], files: [] });
  });
});

describe('useAgentStore.ensureAgentForApp', () => {
  function enableMcp() {
    useAgentStore.setState((state) => ({ settings: {
      ...state.settings, mcp: { ...state.settings.mcp, enabled: true, exposeTools: true },
    } }));
  }

  function catalog(name: string): Awaited<ReturnType<typeof mcpTools.loadMcpToolDefinitions>> {
    return { definitions: [{ name, description: '', parameters: { type: 'object', properties: {} } }], toolMappings: [], errors: [] };
  }

  beforeEach(() => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        apiKey: 'sk-test',
        fastModelEnabled: false,
      }),
      workspacePath: '/tmp/codepapr-test',
      sessions: [
        {
          id: 'session-1',
          name: '任务 1',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: {
        'session-1': [],
      },
      settingsLoaded: true,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _appAgent: null,
    }));
  });

  afterEach(() => {
    createAgentMock.mockImplementation((...args: never[]) =>
      actualCreateAgentRef.current!.createAgent(...args)
    );
    createAgentMock.mockClear();
    invokeMock.mockClear();
  });

  it('creates a dedicated app agent without taking the chat worker', async () => {
    const mockAgent = createMockAgent();
    createAgentMock.mockReturnValue(mockAgent);

    const agent = await useAgentStore.getState().ensureAgentForApp();

    expect(agent).toBe(mockAgent);
    expect(createAgentMock).toHaveBeenCalledTimes(1);
    expect(createAgentMock.mock.calls[0]?.[5]).toMatchObject({ mode: 'app' });
    const state = useAgentStore.getState();
    expect(state._appAgent).toBe(mockAgent);
    expect(state._agent).toBeNull();
    expect(state._agentModel).toBeNull();
    expect(state._agentPromptKey).toBeNull();
    expect(state._agentSessionId).toBeNull();
  });

  it('only refreshes the workspace that owns the app mutation callback', async () => {
    createAgentMock.mockReturnValue(createMockAgent());
    const before = useAgentStore.getState();
    const noteWorkspaceMutation = vi.fn();
    useAgentStore.setState({ noteWorkspaceMutation });
    try {
      await useAgentStore.getState().ensureAgentForApp();
      const runtime = createAgentMock.mock.calls[0][5] as { onWorkspaceMutated: (paths: string[]) => void };
      runtime.onWorkspaceMutated(['same.ts']);
      expect(noteWorkspaceMutation).toHaveBeenCalledWith(['same.ts']);
      useAgentStore.setState({ workspacePath: '/tmp/other-project' });
      runtime.onWorkspaceMutated(['foreign.ts']);
      useAgentStore.getState().closeWorkspace();
      useAgentStore.setState({ workspacePath: before.workspacePath });
      runtime.onWorkspaceMutated(['stale.ts']);
      expect(noteWorkspaceMutation).toHaveBeenCalledTimes(1);
    } finally {
      useAgentStore.setState({ noteWorkspaceMutation: before.noteWorkspaceMutation });
    }
  });

  it('reuses the existing app agent when it is healthy and leaves the chat agent alone', async () => {
    const chat = createMockAgent();
    const existing = createMockAgent();
    useAgentStore.setState({ _agent: chat, _appAgent: existing });
    createAgentMock.mockReturnValue(createMockAgent());

    const agent = await useAgentStore.getState().ensureAgentForApp();

    expect(agent).toBe(existing);
    expect(createAgentMock).not.toHaveBeenCalled();
    expect(useAgentStore.getState()._agent).toBe(chat);
  });

  it('destroys and rebuilds a crashed app agent without touching the chat agent', async () => {
    const destroySpy = vi.fn();
    const chat = createMockAgent();
    const crashed = createMockAgent({ isCrashed: true, destroy: destroySpy });
    const fresh = createMockAgent();
    useAgentStore.setState({ _agent: chat, _appAgent: crashed });
    createAgentMock.mockReturnValue(fresh);

    const agent = await useAgentStore.getState().ensureAgentForApp();

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(agent).toBe(fresh);
    expect(useAgentStore.getState()._appAgent).toBe(fresh);
    expect(useAgentStore.getState()._agent).toBe(chat);
  });

  it('rejects with a settings error when the API key is missing', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({ apiKey: '' }),
    }));
    createAgentMock.mockReturnValue(createMockAgent());

    await expect(useAgentStore.getState().ensureAgentForApp()).rejects.toThrow(/API Key/);
    expect(createAgentMock).not.toHaveBeenCalled();
    expect(useAgentStore.getState()._appAgent).toBeNull();
  });

  it('dedupes concurrent calls into a single agent creation', async () => {
    const mockAgent = createMockAgent();
    createAgentMock.mockReturnValue(mockAgent);

    const [first, second] = await Promise.all([
      useAgentStore.getState().ensureAgentForApp(),
      useAgentStore.getState().ensureAgentForApp(),
    ]);

    expect(first).toBe(mockAgent);
    expect(second).toBe(mockAgent);
    expect(createAgentMock).toHaveBeenCalledTimes(1);
  });

  it('starts the new workspace App agent while the previous MCP discovery is still pending', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    let finishOld!: (value: string) => void;
    const oldDiscovery = new Promise<string>((resolve) => { finishOld = resolve; });
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions')
      .mockReturnValueOnce(oldDiscovery.then(catalog)).mockResolvedValue(catalog('current-workspace-tool'));
    enableMcp();
    invokeMock.mockImplementation((command, args) => {
      if (command === 'grant_workspace_asset_scope') return Promise.resolve();
      return baseInvoke(command, args);
    });
    const other = createMockAgent();
    createAgentMock.mockReturnValue(other);
    const pending = useAgentStore.getState().ensureAgentForApp().catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      useAgentStore.getState().setWorkspacePath('/tmp/other-app-workspace');
      const next = useAgentStore.getState().ensureAgentForApp().catch((error: unknown) => error);
      await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2), { timeout: 400 });
      expect(await next).toBe(other);
      expect(createAgentMock.mock.calls[0]?.[2]).toBe('/tmp/other-app-workspace');
      expect(createAgentMock.mock.calls[0]?.[5]).toMatchObject({ mcpToolDefinitions: catalog('current-workspace-tool').definitions });
      finishOld('old-workspace-tool');
      expect(await pending).toBeInstanceOf(Error);
      expect(useAgentStore.getState()._appAgent).toBe(other);
      expect(createAgentMock).toHaveBeenCalledOnce();
    } finally {
      finishOld('old-workspace-tool');
      await pending;
      discover.mockRestore();
      invokeMock.mockImplementation(baseInvoke);
    }
  });

  it('discards late App readiness after leaving and reopening the same workspace path', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    let finishOld!: (value: string) => void;
    const oldDiscovery = new Promise<string>((resolve) => { finishOld = resolve; });
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions')
      .mockReturnValueOnce(oldDiscovery.then(catalog)).mockResolvedValue(catalog('current-workspace-tool'));
    enableMcp();
    invokeMock.mockImplementation((command, args) => {
      if (command === 'grant_workspace_asset_scope') return Promise.resolve();
      return baseInvoke(command, args);
    });
    const app = createMockAgent();
    createAgentMock.mockReturnValue(app);
    const pending = useAgentStore.getState().ensureAgentForApp().catch((error: unknown) => error);
    try {
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      useAgentStore.getState().setWorkspacePath('/tmp/intermediate-app-workspace');
      useAgentStore.getState().setWorkspacePath('/tmp/codepapr-test');
      finishOld('old-workspace-tool');
      expect(await pending).toBeInstanceOf(Error);
      expect(useAgentStore.getState()._appAgent).toBeNull();
      await expect(useAgentStore.getState().ensureAgentForApp()).resolves.toBe(app);
      expect(createAgentMock).toHaveBeenCalledOnce();
      expect(createAgentMock.mock.calls[0]?.[5]).toMatchObject({ mcpToolDefinitions: catalog('current-workspace-tool').definitions });
    } finally {
      finishOld('old-workspace-tool');
      await pending;
      discover.mockRestore();
      invokeMock.mockImplementation(baseInvoke);
    }
  });

  it('creates a session when none is active', async () => {
    useAgentStore.setState({
      sessions: [],
      activeSessionId: null,
      sessionMessages: {},
    });
    const mockAgent = createMockAgent();
    createAgentMock.mockReturnValue(mockAgent);

    await useAgentStore.getState().ensureAgentForApp();

    const state = useAgentStore.getState();
    expect(state.sessions.length).toBe(1);
    expect(createAgentMock).toHaveBeenCalledWith(
      expect.anything(),
      state.activeSessionId,
      '/tmp/codepapr-test',
      [],
      expect.anything(),
      expect.anything(),
    );
  });

  it('uses one App agent after concurrent requests open the default workspace', async () => {
    const baseInvoke = invokeMock.getMockImplementation()!;
    const defaultPath = '/tmp/app-default-workspace';
    let openDefault!: (result: { path: string }) => void;
    const ensureDefault = vi.fn(() => new Promise<{ path: string }>((resolve) => { openDefault = resolve; }));
    invokeMock.mockImplementation((command, args) => {
      if (command === 'ensure_default_project') return ensureDefault();
      if (command === 'grant_workspace_asset_scope') return Promise.resolve(undefined);
      return baseInvoke(command, args);
    });
    const app = createMockAgent();
    createAgentMock.mockReturnValue(app);
    useAgentStore.setState({ workspacePath: '', activeSessionId: null, sessions: [], sessionMessages: {} });
    const first = useAgentStore.getState().ensureAgentForApp();
    const second = useAgentStore.getState().ensureAgentForApp();
    try {
      await vi.waitFor(() => expect(ensureDefault).toHaveBeenCalledOnce());
      openDefault({ path: defaultPath });
      await expect(Promise.all([first, second])).resolves.toEqual([app, app]);
      expect(createAgentMock).toHaveBeenCalledOnce();
      expect(createAgentMock.mock.calls[0]?.[2]).toBe(defaultPath);
      expect(invokeMock.mock.calls.some(([command]) => command === 'read_memory_file')).toBe(false);
    } finally {
      openDefault?.({ path: defaultPath });
      await Promise.allSettled([first, second]);
      invokeMock.mockImplementation(baseInvoke);
    }
  });

  it('keeps the new settings initialization shared after a superseded one settles', async () => {
    let finishOld!: (content: string) => void;
    let finishNew!: (content: string) => void;
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions')
      .mockReturnValueOnce(new Promise<string>((resolve) => { finishOld = resolve; }).then(catalog))
      .mockReturnValueOnce(new Promise<string>((resolve) => { finishNew = resolve; }).then(catalog));
    enableMcp();
    const app = createMockAgent();
    const destroyChat = vi.fn();
    const chat = createMockAgent({ destroy: destroyChat });
    useAgentStore.setState({ _agent: chat, isLoading: true, _settingsPersistable: false });
    createAgentMock.mockReturnValue(app);
    const stale = useAgentStore.getState().ensureAgentForApp().catch((error: unknown) => error);
    let next: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      useAgentStore.getState().setSettings({ systemPrompt: 'Current runtime preference.' });
      const fresh = useAgentStore.getState().ensureAgentForApp();
      next = fresh.catch((error: unknown) => error);
      await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      finishOld('old-settings-tool');
      expect(await stale).toBeInstanceOf(Error);
      expect(useAgentStore.getState().ensureAgentForApp()).toBe(fresh);
      expect(useAgentStore.getState()._appAgent).toBeNull();
      finishNew('current-settings-tool');
      expect(await next).toBe(app);
      expect(useAgentStore.getState()._agent).toBe(chat);
      expect(destroyChat).not.toHaveBeenCalled();
      expect(createAgentMock).toHaveBeenCalledOnce();
      expect(createAgentMock.mock.calls[0]?.[5]).toMatchObject({
        mcpToolDefinitions: catalog('current-settings-tool').definitions, customPrompt: 'Current runtime preference.',
      });
    } finally {
      finishOld('old-settings-tool');
      finishNew('current-settings-tool');
      await Promise.allSettled([stale, next]);
      useAgentStore.setState({ isLoading: false });
      discover.mockRestore();
    }
  });

  it('loads the bound card before creating the App agent and captures its freshest profile', async () => {
    const character = { ...createEmptyCharacter(), name: 'First Draft', description: 'Outdated persona description' };
    const fresh = { ...character, name: 'Current Card', description: 'Current persona description' };
    const original = useCharactersStore.getState();
    let finishCard!: () => void;
    let finishDiscovery!: (name: string) => void;
    const loadCharacters = vi.fn(async () => {
      await new Promise<void>((resolve) => { finishCard = resolve; });
      useCharactersStore.setState({ loaded: true, characters: [character] });
    });
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions')
      .mockReturnValueOnce(new Promise<string>((resolve) => { finishDiscovery = resolve; }).then(catalog));
    enableMcp();
    useCharactersStore.setState({ loaded: false, characters: [], loadCharacters });
    useAgentStore.setState((state) => ({
      settings: { ...state.settings, experimentalCharacters: true },
      sessions: state.sessions.map((session) => ({ ...session, activeCharacterId: character.id })),
    }));
    const app = createMockAgent();
    createAgentMock.mockReturnValue(app);
    const pending = useAgentStore.getState().ensureAgentForApp();
    try {
      await vi.waitFor(() => expect(loadCharacters).toHaveBeenCalledOnce());
      expect(createAgentMock).not.toHaveBeenCalled();
      finishCard();
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      useCharactersStore.setState({ characters: [fresh] });
      finishDiscovery('current-role-tool');
      await expect(pending).resolves.toBe(app);
      const prompt = createAgentMock.mock.calls[0]?.[5]?.characterPrompt?.prompt;
      expect(prompt).toContain('Current persona description');
      expect(prompt).not.toContain('Outdated persona description');
    } finally {
      finishCard?.();
      finishDiscovery?.('current-role-tool');
      await pending.catch(() => undefined);
      useCharactersStore.setState(original);
      discover.mockRestore();
    }
  });

  it('rejects displaced App setups when the selected session returns to the first session', async () => {
    const finishDiscoveries: Array<(content: string) => void> = [];
    const discover = vi.spyOn(mcpTools, 'loadMcpToolDefinitions')
      .mockImplementation(() => new Promise<string>((resolve) => finishDiscoveries.push(resolve)).then(catalog));
    enableMcp();
    const original = useAgentStore.getState().sessions[0]!;
    const other = { ...original, id: 'session-2' };
    useAgentStore.setState({ sessions: [original, other] });
    const app = createMockAgent();
    createAgentMock.mockReturnValue(app);
    const pending: Promise<unknown>[] = [];
    const begin = () => {
      const result = useAgentStore.getState().ensureAgentForApp().catch((error: unknown) => error);
      pending.push(result);
      return result;
    };

    try {
      const first = begin();
      await vi.waitFor(() => expect(discover).toHaveBeenCalledOnce());
      useAgentStore.getState().selectSession(other.id);
      const second = begin();
      await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      useAgentStore.getState().selectSession(original.id);
      const latest = begin();
      await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(3));

      finishDiscoveries[0]!('displaced-tool');
      finishDiscoveries[1]!('other-session-tool');
      expect(await first).toBeInstanceOf(Error);
      expect(await second).toBeInstanceOf(Error);
      expect(useAgentStore.getState()._appAgent).toBeNull();
      finishDiscoveries[2]!('current-session-tool');
      expect(await latest).toBe(app);
      expect(createAgentMock).toHaveBeenCalledOnce();
      expect(createAgentMock.mock.calls[0]?.[5]).toMatchObject({ mcpToolDefinitions: catalog('current-session-tool').definitions });
    } finally {
      for (const finish of finishDiscoveries) finish('test-finished');
      await Promise.allSettled(pending);
      discover.mockRestore();
    }
  });
});

describe('同会话消息队列（queuedMessages / drain）', () => {
  const originalSendMessage = useAgentStore.getState().sendMessage;

  beforeEach(() => {
    useAgentStore.setState((state) => ({
      ...state,
      settings: normalizeSettings({
        apiKey: 'sk-test',
        fastModelEnabled: false,
      }),
      workspacePath: '/tmp/codepapr-test',
      sessions: [
        {
          id: 'session-1',
          name: '任务 1',
          provider: 'deepseek',
          model: 'deepseek-v4-pro',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
      activeSessionId: 'session-1',
      messages: [],
      sessionMessages: { 'session-1': [] },
      projectDiagnosticsReport: null,
      isLoading: false,
      loadingSessionId: null,
      queuedMessages: {},
      sessionMessagesLoading: false,
      showSettings: false,
      settingsLoaded: true,
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _sessionInputState: {},
    }));
  });

  afterEach(() => {
    useAgentStore.setState({
      sendMessage: originalSendMessage,
      queuedMessages: {},
      isLoading: false,
      loadingSessionId: null,
    });
  });

  it('queueMessage 追加保序；removeQueuedMessage 单条移除；clearQueuedMessages 清空', () => {
    const store = useAgentStore.getState();
    store.queueMessage('session-1', 't1', 'd1', 'agent');
    store.queueMessage('session-1', 't2', 'd2', 'ask');
    let list = useAgentStore.getState().queuedMessages['session-1']!;
    expect(list.map((item) => item.taskText)).toEqual(['t1', 't2']);

    useAgentStore.getState().removeQueuedMessage(list[0].id);
    list = useAgentStore.getState().queuedMessages['session-1']!;
    expect(list.map((item) => item.taskText)).toEqual(['t2']);

    useAgentStore.getState().clearQueuedMessages('session-1');
    expect(useAgentStore.getState().queuedMessages['session-1']).toBeUndefined();
  });

  it('queueMessage 满 MAX_QUEUED_TURNS 后拒绝新条目', () => {
    for (let i = 0; i < MAX_QUEUED_TURNS; i += 1) {
      expect(useAgentStore.getState().queueMessage('session-1', `t${i}`, `d${i}`, 'agent')).toBe(true);
    }
    expect(useAgentStore.getState().queueMessage('session-1', 'overflow', 'overflow', 'agent')).toBe(false);
    expect(useAgentStore.getState().queuedMessages['session-1']).toHaveLength(MAX_QUEUED_TURNS);
  });

  it('队列所属会话（前台）回合结束时自动发送队首，仅发一条', async () => {
    const sendSpy = vi.fn(async () => true);
    useAgentStore.setState((state) => ({
      ...state,
      sendMessage: sendSpy,
      isLoading: true,
      loadingSessionId: 'session-1',
    }));
    useAgentStore.getState().queueMessage('session-1', 'q1', 'Q1', 'agent');
    useAgentStore.getState().queueMessage('session-1', 'q2', 'Q2', 'ask');

    // 模拟回合结束（与 sendMessage 收尾同构的 isLoading 跃迁）。
    useAgentStore.setState({ isLoading: false, loadingSessionId: null });

    await waitForCondition(() => sendSpy.mock.calls.length > 0, 20);
    expect(sendSpy).toHaveBeenCalledWith('q1', 'Q1', 'agent', undefined, undefined);
    const remaining = useAgentStore.getState().queuedMessages['session-1'] ?? [];
    expect(remaining.map((item) => item.taskText)).toEqual(['q2']);
  });

  it('drain 的 sendMessage 被拒（返回 false）时队首原样放回', async () => {
    const sendSpy = vi.fn(async () => false);
    useAgentStore.setState((state) => ({
      ...state,
      sendMessage: sendSpy,
      isLoading: true,
      loadingSessionId: 'session-1',
    }));
    useAgentStore.getState().queueMessage('session-1', 'q1', 'Q1', 'agent');

    useAgentStore.setState({ isLoading: false, loadingSessionId: null });

    await waitForCondition(() => sendSpy.mock.calls.length > 0, 20);
    // 拒绝路径在 sendMessage resolve 后放回队首。
    await waitForCondition(
      () => (useAgentStore.getState().queuedMessages['session-1'] ?? []).length === 1,
      20,
    );
    expect(useAgentStore.getState().queuedMessages['session-1']![0].taskText).toBe('q1');
  });

  it('其他会话的回合结束不会消费本会话队列', async () => {
    const sendSpy = vi.fn(async () => true);
    useAgentStore.setState((state) => ({
      ...state,
      sendMessage: sendSpy,
      isLoading: true,
      loadingSessionId: 'session-2',
    }));
    useAgentStore.getState().queueMessage('session-1', 'q1', 'Q1', 'agent');

    useAgentStore.setState({ isLoading: false, loadingSessionId: null });
    await waitForMacrotask();
    await waitForMacrotask();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(useAgentStore.getState().queuedMessages['session-1']).toHaveLength(1);
  });

  it('切回有队列且空闲的会话时触发 drain', async () => {
    useAgentStore.setState((state) => ({
      ...state,
      sessions: [
        ...state.sessions,
        { id: 'session-2', name: '任务 2', provider: 'deepseek', model: 'm', createdAt: 1, updatedAt: 1 },
      ],
    }));
    const sendSpy = vi.fn(async () => true);
    useAgentStore.setState({ sendMessage: sendSpy });
    useAgentStore.getState().queueMessage('session-2', 'q1', 'Q1', 'agent');

    useAgentStore.setState({ activeSessionId: 'session-2' });
    await waitForCondition(() => sendSpy.mock.calls.length > 0, 20);
    expect(sendSpy).toHaveBeenCalledWith('q1', 'Q1', 'agent', undefined, undefined);
  });

  it('删除会话时其队列一并丢弃', () => {
    useAgentStore.getState().queueMessage('session-1', 'q1', 'Q1', 'agent');
    expect(useAgentStore.getState().queuedMessages['session-1']).toHaveLength(1);

    useAgentStore.getState().deleteSession('session-1');

    expect(useAgentStore.getState().queuedMessages['session-1']).toBeUndefined();
  });
});
