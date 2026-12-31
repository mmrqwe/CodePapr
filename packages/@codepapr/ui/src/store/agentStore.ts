import { create } from 'zustand';
import { invoke } from '@tauri-apps/api/core';
import { applyBrowserEngine } from './browserViewStore';
import {
  applySkillEnablement,
  BUILTIN_AGENTS,
  type AgentDefinition,
  type SkillDefinition,
  mergeAgentDefinitions,
  sanitizeAgentPrompt,
  buildContextSnapshot,
} from '@codepapr/core';
import type { IToolDefinition } from '@codepapr/types';
import { CacheValidator, RequestBuilder } from '@codepapr/api';
import { createId } from '../utils/createId';
import { getTranslation } from '../utils/i18n';
import { compareWorkspacePaths } from '../utils/workspaceIdentity';
import {
  applyImageDataToMessages,
  collectUnresolvedImagePaths,
  loadChatImageData,
} from '../utils/chatImageStore';
import {
  loadSessions,
  rememberLoadedMessageBatch,
  invalidateMessageBatchHash,
  loadAllProjectMeta,
  enqueueProjectStateSave,
  waitForPendingProjectStateSave,
  loadContextCompactions,
  archiveSessionById,
  restoreSessionById,
  loadArchivedSessions as loadArchivedSessionsFromDb,
  type ProjectSessionMeta,
} from '../utils/projectStorage';
import { getContextSurfaceCached, forgetContextSurface, hydrateSessionContext } from './internals/contextSurfaceStore';
import { runProjectDiagnostics } from '../utils/projectDiagnostics';
import { loadAppSettings, queueAppSettingsSave, readSettingsForMerge } from '../utils/appSettingsStorage';
import { mergeSettings } from '../utils/settingsMerge';
import { settingsUnavailableMessage } from '../utils/settingsFormStorage';
import { createCheckpointLoader } from './internals/workspaceCheckpoints';
import { acquireSleepPrevention, releaseSleepPrevention } from '../utils/sleepPrevention';
import { warmupLspForWorkspace, stopWorkspaceLsp } from '../utils/lspWarmup';
import { IS_LITE } from '../buildFlavor';
import { grantWorkspaceAssetScope } from '../utils/workspaceAssetScope';
import { restoreTodoListContexts, resetTodoListContext } from '../tools/todoListRegistry';
import { flushPendingTodoPersist } from '../tools/todoListTool';
import { loadMcpToolDefinitions, setMcpSettingsResolver, syncMcpSettings } from '../tools/mcpTools';
import {
  loadSkillDefinitions,
  loadAgentDefinitions,
  loadProjectRulesSection,
  ensureProjectAgentsFile,
  ensureDefaultSearchSkill,
} from '../utils/projectConfigLoader';

import {
  createEmptyConversationStats,
  DEFAULT_SETTINGS,
} from './internals/defaults';
import {
  getProviderLabel as _getProviderLabel,
  getSettingsError,
  isApiConfigured as _isApiConfigured,
  normalizeSettings,
  normalizeSettingsUpdate,
  resolveProviderName,
} from './internals/settingsNormalizer';
import { getSessionConversationStats } from './internals/stats';
import {
  normalizeSessionMetaList,
  sanitizeMessageForPersistence,
} from './internals/persistence';
import { ProjectSaveBaseline } from './internals/projectSaveBaseline';
import { adoptScratchSessions, readWorkspaceHistory } from './internals/workspaceHistory';
import { saveCurrentProjectState } from './internals/projectSnapshot';
import { createConversationRestoreActions } from './internals/conversationRestore';
import { bindInitialDraft, captureRemovedSession, clearQuestionDraft, evictSessionMessageCache, readSessionHistory } from './internals/sessionHistory';
import {
  buildAgentRuntimeSystemPrompt,
  buildAgentSessionBootstrapPrompt,
  captureSessionCharacterPrompt,
} from './internals/promptBuilders';
import {
  buildAgentSessionParts,
  createAgent,
  type AgentRuntimeConfig,
} from './internals/agentFactory';
import type { AgentRuntimeHandle } from '../agent/WorkerBackedAgent';
import { handleWorkspaceMutation } from './internals/backgroundDiagnostics';
import { createSendMessage, resetSendMessageWorkspaceGuards } from './internals/sendMessage';
import { cancelSessionAndInvalidate } from './internals/sessionAgent';
import { resetWorkspaceEphemeralState } from './internals/workspaceEphemeralReset';
import { createSessionProjectMemoryReader } from './internals/sessionProjectMemory';
import { finishCancelledTurn } from './internals/messageMutators';
import { useGoalStore } from './goalStore';
import { sortRecentWorkspaces } from './internals/recentWorkspaces';
import { recentWorkspaceError, updateRecentWorkspaces } from '../utils/recentWorkspaceStorage';
import { toast } from './toastStore';
import { applySessionCharacterMap, syncActiveCharacterFromSession, useCharactersStore } from './charactersStore';
import type {
  AgentActions,
  AgentState,
  SessionMeta,
  Settings,
  StoreGet,
  StoreSet,
  UIMessage,
} from './internals/types';
import { createQueuedTurnActions } from './internals/queuedTurns';

// Re-exports preserved for the public agentStore module surface
export type {
  ApiFormat,
  ApiMode,
  CumulativeStats,
  AttachedFileMeta,
  ImagePreview,
  Lang,
  ModelProfile,
  PendingRestoreUndo,
  ProviderName,
  QueuedTurnMessage,
  ResetToMessageResult,
  SessionInputState,
  SessionMeta,
  Settings,
  TextFileAttachment,
  ThinkingPayload,
  UIMessage,
  UIToolInvocation,
  UndoConversationResetResult,
  WorkspaceEntry,
} from './internals/types';
export { MAX_QUEUED_PAYLOAD_MIB, MAX_QUEUED_TURNS } from './internals/types';
export {
  createDefaultProfile,
  findProfileById,
  getProviderLabel,
  getSettingsError,
  isApiConfigured,
  normalizeSettings,
  resolveFastProfile,
  resolveMentorProfile,
  resolvePrimaryProfile,
  resolveProviderName,
  resolveThinkingPayload,
} from './internals/settingsNormalizer';

// Marker to silence unused-import lint for re-exported helpers
void _getProviderLabel;
void _isApiConfigured;

interface AppAgentInitialization {
  scopeKey: string;
  promise: Promise<AgentRuntimeHandle>;
}

let appAgentEnsureInFlight: AppAgentInitialization | null = null;
let agentConfigRevision = 0;
let workspaceConfigReadiness: {
  workspaceSeq: number;
  path: string;
  promise: Promise<void>;
  supersede: () => void;
} | null = null;

/** 历史可见时规则可能仍在加载。等待同一项目中最后发起的刷新。 */
function pendingProjectConfig(path: string, workspaceSeq: number): Promise<void> | undefined {
  const current = workspaceConfigReadiness;
  if (current?.workspaceSeq !== workspaceSeq || current.path !== path) return;
  return current.promise.then(() => pendingProjectConfig(path, workspaceSeq));
}

// openWorkspace 的工作区身份令牌：每次打开递增；异步加载完成后凭令牌判断
// 是否仍是当前工作区，防止旧加载结果覆盖新工作区（读旧覆新）。
let openWorkspaceSeq = 0;
let loadSettingsSeq = 0;
// 仅在真正离开项目时递增。尝试打开失效路径不得中止仍在使用的项目。
let activeWorkspaceRevision = 0;
let historyReadSeq = 0;
let diagnosticsRequestSeq = 0;
let archivedSessionsLoadSeq = 0;

export function getWorkspaceSelectionRevision(): number {
  return openWorkspaceSeq;
}

export function getActiveWorkspaceRevision(): number {
  return activeWorkspaceRevision;
}

/** Claim the displayed question once. Only undo this exact change on a refused submission. */
export function beginPlanAnswer(sessionId: string, messageId: string): (() => void) | undefined {
  const state = useAgentStore.getState();
  if (state.activeSessionId !== sessionId) return;
  const question = state.messages.find((message) => message.id === messageId);
  if (!question || question.questionAnswered) return;
  const revision = activeWorkspaceRevision;
  const replace = (expected: UIMessage, next: UIMessage) => {
    const current = useAgentStore.getState();
    const active = current.activeSessionId === sessionId;
    const source = active ? current.messages : current.sessionMessages[sessionId];
    if (revision !== activeWorkspaceRevision || !source?.includes(expected)) return false;
    const messages = source.map((message) => message === expected ? next : message);
    useAgentStore.setState({
      ...(active ? { messages } : {}),
      sessionMessages: { ...current.sessionMessages, [sessionId]: messages },
    });
    return true;
  };
  const answered = { ...question, questionAnswered: true };
  if (!replace(question, answered)) return;
  return () => {
    if (replace(answered, question)) void saveCurrentProjectState(useAgentStore.getState());
  };
}

// A→B→A 时第一次 A 的迟到结果不能替换第二次读取的历史、版本号或图片。
function beginHistoryRead(get: StoreGet, path: string, id: string) {
  const revision = activeWorkspaceRevision;
  const request = ++historyReadSeq;
  return () => request === historyReadSeq && revision === activeWorkspaceRevision
    && get().workspacePath === path && get().activeSessionId === id;
}

async function loadSelectedSessionHistory(get: StoreGet, set: StoreSet, path: string, id: string): Promise<boolean> {
  const isCurrent = beginHistoryRead(get, path, id);
  const history = await readSessionHistory(path, id, isCurrent).catch(() => null);
  const current = get();
  if (!isCurrent() || !current.sessionMessagesLoading) return false;

  const messages = history?.messages ?? [];
  if (history) {
    rememberLoadedMessageBatch(
      path, id, messages.map(sanitizeMessageForPersistence), history.revision, current.sessions.find((s) => s.id === id), messages,
    );
  }
  set((s) => ({
    messages,
    sessionMessages: { ...s.sessionMessages, [id]: messages },
    sessionMessagesLoading: false,
    // 读失败时显示空列表，但绝不能把空列表写回覆盖数据库历史。
    _messageLoadFailedSessions: { ...s._messageLoadFailedSessions, [id]: !history },
  }));
  evictSessionMessageCache(get, set, [id]);
  return Boolean(history);
}

function appAgentScopeKey(get: StoreGet): string {
  const { workspacePath, activeSessionId, sessions, settings } = get();
  const characterId = settings.experimentalCharacters
    ? sessions.find((session) => session.id === activeSessionId)?.activeCharacterId
    : undefined;
  return JSON.stringify([workspacePath, workspacePath ? activeWorkspaceRevision : null,
    agentConfigRevision, activeSessionId, characterId]);
}

async function loadLegacySessionBindings(path: string, sessions: ProjectSessionMeta[]): Promise<ProjectSessionMeta[]> {
  if (sessions.every((session) => session.activeCharacterId !== undefined)) return sessions;
  const meta = await loadAllProjectMeta(path).catch(() => ({}) as Record<string, unknown>);
  return applySessionCharacterMap(sessions, meta.session_active_characters as Record<string, string | null> | undefined);
}

/** 销毁当前 agent 句柄（回收 Worker 进程 / 心跳定时器 / 事件监听器）。
 *  所有把 _agent 置 null 或替换掉的路径都必须先调用它，否则每个被丢弃的
 *  WorkerBackedAgent 会带着活 Worker + 5s 心跳 interval + visibilitychange
 *  监听器泄漏到应用退出。destroy() 内部会 reject 全部 pending 请求
 *  （以 WorkerCrashError 走崩溃恢复），不会让 await 中的回合挂死。
 *  注意：不要在 set() 的 updater 函数内调用（updater 必须无副作用）。 */
function disposeAgentHandle(get: StoreGet): void {
  const agent = get()._agent;
  if (!agent) return;
  try {
    agent.destroy();
  } catch {
    // already torn down
  }
}

// Only a deliberate configuration refresh permits an old worker to finish.
// A crash, replacement or workspace change still invalidates its responses.
const finishingAppAgents = new WeakSet<AgentRuntimeHandle>();
export function isFinishingAppAgent(agent: AgentRuntimeHandle): boolean {
  return finishingAppAgents.has(agent);
}

function disposeAppAgentHandle(get: StoreGet, finishRequests = false): void {
  const agent = get()._appAgent;
  if (!agent) return;
  try {
    if (finishRequests && agent.hasActiveAppAgentRequests?.() && agent.detachAndCleanupWhenIdle) {
      finishingAppAgents.add(agent);
      agent.detachAndCleanupWhenIdle();
      return;
    }
    agent.destroy();
  } catch {
    // already torn down
  }
}

function disposeWorkspaceAgents(get: StoreGet): void {
  appAgentEnsureInFlight = null;
  workspaceConfigReadiness?.supersede();
  workspaceConfigReadiness = null;
  disposeAgentHandle(get);
  disposeAppAgentHandle(get);
}

/** 配置变动只影响下一轮。保留当前聊天句柄，使停止按钮仍能取消正在执行的请求。 */
function invalidateProjectAgents(get: StoreGet, preserveAppInitialization = false): Partial<AgentState> {
  if (!preserveAppInitialization) agentConfigRevision += 1;
  const running = get().isLoading;
  if (!running) disposeAgentHandle(get);
  disposeAppAgentHandle(get, true);
  return {
    ...(!running && { _agent: null, _agentSessionId: null }),
    _agentModel: null,
    _agentPromptKey: null,
    _appAgent: null,
  };
}

function prepareSessionRollback(get: StoreGet, set: StoreSet, session: SessionMeta, archive?: SessionMeta) {
  const revision = activeWorkspaceRevision;
  const before = get();
  const { workspacePath } = before;
  const affectedArchive = !!archive || before.archivedSessions.includes(session);
  const restore = captureRemovedSession(before, session);
  return (persist = true) => {
    const state = get();
    if (revision !== activeWorkspaceRevision || state.workspacePath !== workspacePath ||
        state.sessions.some((item) => item.id === session.id)) return;
    // 归档后又删除、恢复等操作优先，不能重复写回同一个会话。
    if (state.archivedSessions.find((item) => item.id === session.id) !== archive) return;
    if (affectedArchive) archivedSessionsLoadSeq += 1;
    restore(set);
    if (persist) void saveCurrentProjectState(get());
    return true;
  };
}

/** 从侧栏/内存卸下会话（删除与归档共用）。归档时保留 checkpoint 与 DB 行。 */
function detachSessionFromUi(
  get: StoreGet,
  set: StoreSet,
  id: string,
  archive = false,
): void {
  const running = get();
  if (running.loadingSessionId === id) useGoalStore.getState().abortGoal();
  if (!archive) resetTodoListContext(id);
  if (running._agentSessionId === id && running._agent) {
    disposeAgentHandle(get);
  }
  if (running.workspacePath) {
    forgetContextSurface(running.workspacePath, id);
  }
  set((s) => {
    const sessions = s.sessions.filter((x) => x.id !== id);
    const isActive = s.activeSessionId === id;
    const isAgentOwner = s._agentSessionId === id;
    const wasLoading = s.loadingSessionId === id;
    const sessionMessages = { ...s.sessionMessages };
    const sessionConversationStats = { ...s.sessionConversationStats };
    const sessionInputState = { ...s._sessionInputState };
    const queuedMessages = { ...s.queuedMessages };
    delete sessionMessages[id];
    // 旧会话可能没有单独统计。归档后仍用此记录识别项目所属的清单，重启时归档列表尚未加载。
    if (archive) sessionConversationStats[id] ??= isActive ? s.conversationStats : createEmptyConversationStats();
    else delete sessionConversationStats[id];
    delete sessionInputState[id];
    delete queuedMessages[id];
    return {
      sessions,
      activeSessionId: isActive ? null : s.activeSessionId,
      messages: isActive ? [] : s.messages,
      sessionMessagesLoading: isActive ? false : s.sessionMessagesLoading,
      sessionMessages,
      sessionConversationStats,
      conversationStats: isActive ? createEmptyConversationStats() : s.conversationStats,
      isLoading: wasLoading ? false : s.isLoading,
      loadingSessionId: wasLoading ? null : s.loadingSessionId,
      _stopRequestedSeq: wasLoading ? s._stopRequestedSeq + 1 : s._stopRequestedSeq,
      // 队列与 loading 在同一 set 中清理：drain 订阅读到的 prevState 队列已为空，
      // 不会向被删除的会话补发回合。
      queuedMessages,
      _agent: isAgentOwner ? null : s._agent,
      _agentModel: isAgentOwner ? null : s._agentModel,
      _agentPromptKey: isAgentOwner ? null : s._agentPromptKey,
      _agentSessionId: isAgentOwner ? null : s._agentSessionId,
      _latestContextSnapshot: isActive ? null : s._latestContextSnapshot,
      _sessionInputState: sessionInputState,
      _sessionLru: s._sessionLru.filter((x) => x !== id),
      _messageCheckpoints: archive ? s._messageCheckpoints : Object.fromEntries(
        Object.entries(s._messageCheckpoints).filter(
          ([, entry]) => entry.sessionId !== id
        )
      ),
      _pendingRestoreUndos: s._pendingRestoreUndos.filter(
        (entry) => entry.sessionId !== id
      ),
    };
  });
}

const SETTINGS_READ_WARNING = '设置加载失败，更改将不会被保存到磁盘';
const SETTINGS_SAVE_FAILURE = '设置保存失败：';

/** 回滚点、设置读取和设置写入共用提示栏。写入成功只代表设置写入故障已恢复。 */
function clearSettingsSaveError(get: StoreGet, set: StoreSet): void {
  if (get()._persistenceError?.startsWith(SETTINGS_SAVE_FAILURE)) set({ _persistenceError: null });
}

function persistAppSettings(get: StoreGet, set: StoreSet, settings: Settings): void {
  void queueAppSettingsSave(settings).then(
    () => clearSettingsSaveError(get, set),
    (err) => {
      const message = SETTINGS_SAVE_FAILURE + (err instanceof Error ? err.message : String(err));
      const previous = get()._persistenceError;
      if (!previous || previous.startsWith(SETTINGS_SAVE_FAILURE)) set({ _persistenceError: message });
      toast.error(message);
    },
  );
}

/** Reload settings without opening a recent project or applying unsaved form values. */
export async function mergeSettingsDraft(
  changes: Partial<Settings>,
  validate?: (result: ReturnType<typeof mergeSettings>) => void,
) {
  const { getState: get, setState: set } = useAgentStore;
  const previous = get().settings;
  const snapshot = await readSettingsForMerge();
  if (get().settings !== previous || !get()._settingsPersistable) throw new Error('Settings changed during reload');
  const latest = normalizeSettings(snapshot.latest, 'stored');
  const desired = changes.modelProfiles || changes.primaryProfileId || changes.fastProfileId || changes.mentorProfileId
    ? normalizeSettingsUpdate(previous, changes) : { ...previous, ...changes };
  const result = mergeSettings(normalizeSettings(snapshot.baseline, 'stored'), desired, latest);
  validate?.(result);
  snapshot.accept();
  applySettings(get, set, latest);
  clearSettingsSaveError(get, set);
  if (JSON.stringify(previous.mcp) !== JSON.stringify(latest.mcp)) {
    // Apply only the already-persisted policy. No tool discovery or draft launch.
    try {
      await syncMcpSettings(latest.mcp);
    } catch {
      toast.error(latest.lang === 'en' ? 'Settings reloaded, but MCP connections could not be refreshed. Restart the app.'
        : latest.lang === 'zh-TW' ? '設定已重新載入，MCP 連線更新失敗，請重新啟動應用程式。'
          : '设置已重新加载，MCP 连接更新失败，请重启应用。');
    }
  }
  return result;
}

function applySettings(get: StoreGet, set: StoreSet, settings: Settings, preserveAgent = false): void {
  const { settings: previous } = get();
  // 让正在运行的回合用原配置跑完，但下一条消息必须按新配置重建 agent。
  if (preserveAgent) {
    set({ settings });
  } else {
    set({ settings, ...invalidateProjectAgents(get) });
  }
  // Local appearance changes can still arrive while settings are read-only.
  // Never push fallback permission, language server or browser settings to the host.
  if (!get()._settingsPersistable) return;
  void invoke('set_external_access_yolo', { enabled: settings.folderAccessYolo }).catch(() => undefined);
  if (!IS_LITE) void invoke('lsp_set_disabled_families', { families: settings.lspDisabledFamilies }).catch(() => undefined);
  if (settings.browserEngine !== previous.browserEngine ||
      settings.browserSoftwareRendering !== previous.browserSoftwareRendering) {
    void applyBrowserEngine(settings.browserEngine, settings.browserSoftwareRendering);
  }
}

/** 为 App Agent 确保存在可用 Agent（独立 Worker，不占用聊天 `_agent`）。
 *  与 sendMessage 的创建路径对齐，但只产出「宿主」：空上下文、不绑定会话。 */
async function ensureAgentForAppInternal(
  get: StoreGet,
  set: StoreSet,
  initialization: AppAgentInitialization,
): Promise<AgentRuntimeHandle> {
  const ensureCurrent = () => {
    if (appAgentEnsureInFlight !== initialization || initialization.scopeKey !== appAgentScopeKey(get)) {
      throw new Error('工作区、会话或 Agent 配置已变更，请重试');
    }
  };
  ensureCurrent();
  const workspacePath = get().workspacePath;
  const workspaceSeq = activeWorkspaceRevision;
  await pendingProjectConfig(workspacePath, workspaceSeq);
  ensureCurrent();
  const existing = get()._appAgent;
  if (existing && !existing.isCrashed()) return existing;
  if (existing) {
    try {
      existing.destroy();
    } catch {
      // already torn down
    }
    set({ _appAgent: null });
  }

  const normalizedSettings = normalizeSettings(get().settings);
  const settingsError = getSettingsError(normalizedSettings);
  if (settingsError) throw new Error(settingsError);

  if (!workspacePath.trim()) {
    const defaultPath = await get().ensureDefaultWorkspace();
    if (!defaultPath || get().workspacePath !== defaultPath) {
      throw new Error('没有可用的默认工作区，无法初始化 Agent');
    }
    // Opening the default workspace intentionally changes the owner. Join the
    // same readiness promise as any request already issued in the new scope.
    return get().ensureAgentForApp();
  }

  let sessionId = get().activeSessionId;
  if (!sessionId) {
    get().newSession();
    sessionId = get().activeSessionId;
    initialization.scopeKey = appAgentScopeKey(get);
  }
  if (!sessionId) {
    throw new Error('无法初始化会话');
  }
  const boundCharacterId = normalizedSettings.experimentalCharacters
    ? get().sessions.find((session) => session.id === sessionId)?.activeCharacterId : null;
  if (boundCharacterId && !useCharactersStore.getState().loaded) {
    await useCharactersStore.getState().loadCharacters();
    ensureCurrent();
  }

  let mcpToolDefinitions: IToolDefinition[] = [];
  let mcpToolMappings: Array<{ serverId: string; toolName: string; displayName: string }> = [];
  if (normalizedSettings.agentToolProfile !== 'minimal' && normalizedSettings.mcp.enabled && normalizedSettings.mcp.exposeTools) {
    try {
      const loadedMcpTools = await loadMcpToolDefinitions(normalizedSettings.mcp);
      mcpToolDefinitions = loadedMcpTools.definitions;
      mcpToolMappings = loadedMcpTools.toolMappings;
    } catch {
      // MCP 工具发现失败：跳过
    }
  }

  await pendingProjectConfig(workspacePath, workspaceSeq);
  ensureCurrent();
  const state = get();
  const characterPrompt = captureSessionCharacterPrompt(normalizedSettings, state.sessions, sessionId, 'app');

  const runtimeConfig: AgentRuntimeConfig = {
    onWorkspaceMutated: (paths) => {
      if (activeWorkspaceRevision === workspaceSeq && get().workspacePath === workspacePath) {
        get().noteWorkspaceMutation(paths);
      }
    },
    rulesSection: state._projectRulesSection,
    customPrompt: normalizedSettings.systemPrompt,
    characterPrompt,
    lang: normalizedSettings.lang,
    mode: 'app',
    skillDefinitions: state._skillDefinitions,
    agentDefinitions: state._agentDefinitions,
    mcpToolDefinitions,
    mcpToolMappings,
  };

  const agent = createAgent(normalizedSettings, sessionId, workspacePath, [], {}, runtimeConfig);
  set({ _appAgent: agent });
  return agent;
}

function leaveWorkspace(get: StoreGet): void {
  const previousPath = get().workspacePath;
  void flushPendingConversationState();
  openWorkspaceSeq += 1;
  activeWorkspaceRevision += 1;
  disposeWorkspaceAgents(get);
  resetWorkspaceEphemeralState(previousPath);
  resetSendMessageWorkspaceGuards();
  if (!IS_LITE && previousPath) void stopWorkspaceLsp(previousPath);
}

export function createWorkspaceResetPatch(path = '', error: string | null = null) {
  return {
    workspacePath: path,
    workspaceMutationVersion: 0,
    projectGraphLoading: false,
    projectGraphPhase: null,
    sessions: [],
    archivedSessions: [],
    activeSessionId: null,
    messages: [],
    sessionMessages: {},
    skillEnabledById: {},
    conversationStats: createEmptyConversationStats(),
    sessionConversationStats: {},
    sessionMessagesLoading: false,
    _messageLoadFailedSessions: {},
    _pendingChatJump: null,
    _pendingSelectLocation: null,
    projectDiagnosticsReport: null,
    isLoading: false,
    loadingSessionId: null,
    queuedMessages: {},
    _agent: null,
    _agentModel: null,
    _agentPromptKey: null,
    _agentSessionId: null,
    _appAgent: null,
    _latestContextSnapshot: null,
    _sessionInputState: {},
    _scratchOrigin: null,
    _projectRulesSection: '',
    _skillDefinitions: [],
    _agentDefinitions: [...BUILTIN_AGENTS],
    _taskChecklists: {},
    _pendingRestoreUndos: [],
    _saveBaseline: new ProjectSaveBaseline(),
    _restoringConversation: false,
    _messageCheckpoints: {},
    _gitReady: false,
    _gitReadyError: null,
    _checkpointError: null,
    _persistenceError: error === SETTINGS_READ_WARNING || error?.startsWith(SETTINGS_SAVE_FAILURE) ? error : null,
    _checkpointSeq: 0,
    _turnSeq: 0,
    _sessionLru: [],
  };
}

async function restoreInitialProject(settings: Settings, load: number): Promise<void> {
  const get = useAgentStore.getState;
  const recent = sortRecentWorkspaces(settings.recentWorkspaces);
  for (const entry of recent) {
    const opening = get().openWorkspace(entry.path);
    const request = openWorkspaceSeq;
    try {
      await opening;
      return;
    } catch (error) {
      // 数据库暂时忙碌或磁盘尚未挂载，保留最近项目以便重试。
      if (request !== openWorkspaceSeq || load !== loadSettingsSeq) return;
      const detail = error instanceof Error ? error.message : String(error);
      toast.error(settings.lang === 'en' ? `Could not open ${entry.path}. ${detail}`
        : settings.lang === 'zh-TW' ? `無法開啟專案「${entry.path}」。${detail}`
          : `无法打开项目「${entry.path}」。${detail}`);
    }
  }
  // 仅首次使用时自动创建。最近项目加载失败时保留原路径和当前工作区。
  if (!recent.length && !get().workspacePath) await get().ensureDefaultWorkspace({ restoreLastSession: true });
}

export const useAgentStore = create<AgentState & AgentActions>()((set, get, store) => ({
      settings: DEFAULT_SETTINGS,
      workspacePath: '',
  workspaceMutationVersion: 0,
      _pendingRestoreUndos: [],
      _saveBaseline: new ProjectSaveBaseline(),
      _restoringConversation: false,
      sessions: [],
      archivedSessions: [],
      activeSessionId: null,
      messages: [],
      sessionMessages: {},
      skillEnabledById: {},
      conversationStats: createEmptyConversationStats(),
      sessionConversationStats: {},
      sessionMessagesLoading: false,
      projectDiagnosticsReport: null,
      isLoading: false,
      loadingSessionId: null,
      queuedMessages: {},
      projectGraphLoading: false,
      projectGraphPhase: null as null | { phase: string; current: number; total: number },
      showSettings: false,
      settingsLoaded: false,
      _restoringInitialProject: false,
      _settingsPersistable: false,
      _messageLoadFailedSessions: {},
      _agent: null,
      _agentModel: null,
      _agentPromptKey: null,
      _agentSessionId: null,
      _appAgent: null,
      _sessionInputState: {},
      _scratchOrigin: null,
      _requestBuilder: new RequestBuilder(),
      _cacheValidator: new CacheValidator(),
      _projectRulesSection: '',
      _skillDefinitions: [],
      _agentDefinitions: [...BUILTIN_AGENTS],
      _taskChecklists: {},
      _messageCheckpoints: {},
      _gitReady: false,
      _gitReadyError: null,
      _checkpointError: null,
      _persistenceError: null,
      _checkpointSeq: 0,
      _turnSeq: 0,
      _stopRequestedSeq: 0,
      _latestContextSnapshot: null,
      _currentMode: 'agent',
      _sessionLru: [],
      _pendingChatJump: null,
      _pendingSelectLocation: null,

      loadSettings: async ({ restoreWorkspace = true, signal } = {}) => {
        const initialRequest = openWorkspaceSeq;
        const load = ++loadSettingsSeq;
        let settings = get().settings;
        try {
          const storedSettings = await loadAppSettings(signal);
          if (load !== loadSettingsSeq || signal?.aborted) return;
          settings = normalizeSettings(storedSettings ?? get().settings, 'stored');
          set({
            settings, settingsLoaded: true, _settingsPersistable: true,
            _restoringInitialProject: restoreWorkspace,
            ...invalidateProjectAgents(get),
            ...(get()._persistenceError === SETTINGS_READ_WARNING ? { _persistenceError: null } : {}),
          });
          await applyBrowserEngine(settings.browserEngine, settings.browserSoftwareRendering);
          if (load !== loadSettingsSeq) return;
          void invoke('set_external_access_yolo', { enabled: settings.folderAccessYolo }).catch(() => undefined);
          if (!IS_LITE) void invoke('lsp_set_disabled_families', { families: settings.lspDisabledFamilies }).catch(() => undefined);

          // No proactive write-back on load: legacy plaintext-key migration is
          // already handled (and re-persisted) by the backend's
          // migrate_and_inject_secrets. Writing normalized settings back here
          // would run on every launch and could feed an empty apiKey into the
          // vault (interpreted as "user cleared the key") when vault injection
          // returns nothing, destroying a stored key.
        } catch (error) {
          if (load !== loadSettingsSeq || signal?.aborted) return;
          // 加载失败：内存中是默认设置。保持 _settingsPersistable=false，
          // 禁止后续自动回写，避免用默认值（含空 apiKey）摧毁磁盘上的真实配置。
          settings = get().settings;
          set({ settingsLoaded: true, _settingsPersistable: false, _restoringInitialProject: false,
            ...invalidateProjectAgents(get) });
          toast.error(`${settingsUnavailableMessage(settings.lang)} ${error instanceof Error ? error.message : String(error)}`);
          return;
        }

        if (!restoreWorkspace) return;
        try {
          if (initialRequest === openWorkspaceSeq) await restoreInitialProject(settings, load);
        } finally {
          if (load === loadSettingsSeq) set({ _restoringInitialProject: false });
        }
      },

      setSettings: (partial, options) => {
        const settings = normalizeSettingsUpdate(get().settings, partial);
        applySettings(get, set, settings, options?.preserveAgent);
        // 加载失败时内存里是默认值，不能让空 apiKey 覆盖磁盘里的凭据。
        if (get()._settingsPersistable) {
          persistAppSettings(get, set, settings);
        } else {
          set({ _persistenceError: SETTINGS_READ_WARNING });
        }
      },

      saveSettingsDraft: async (partial) => {
        for (;;) {
          const { settings: previous, settingsLoaded, _settingsPersistable } = get();
          if (!settingsLoaded || !_settingsPersistable) {
            throw new Error(settingsUnavailableMessage(previous.lang));
          }
          const settings = normalizeSettingsUpdate(previous, partial);
          settings.recentWorkspaces = previous.recentWorkspaces;
          await queueAppSettingsSave(settings, { draft: true });
          const current = get().settings;
          if (!get()._settingsPersistable) continue;
          if (current !== previous) {
            // Recent projects commit separately. Only another full settings
            // edit requires merging the draft again at the end of the queue.
            const fields = Object.keys(current) as Array<keyof Settings>;
            if (fields.some(key => key !== 'recentWorkspaces' && current[key] !== previous[key])) continue;
            settings.recentWorkspaces = current.recentWorkspaces;
          }
          applySettings(get, set, settings);
          clearSettingsSaveError(get, set);
          return;
        }
      },

      setWorkspacePath: (path) => {
        const previousPath = get().workspacePath;
        if (previousPath !== path) void flushPendingConversationState();
        disposeWorkspaceAgents(get);
        if (previousPath !== path) {
          openWorkspaceSeq += 1;
          activeWorkspaceRevision += 1;
          resetWorkspaceEphemeralState(previousPath);
          resetSendMessageWorkspaceGuards();
        }
        set((s) => {
          if (s.workspacePath === path) {
            return { workspacePath: path, _agent: null, _appAgent: null, workspaceMutationVersion: 0 };
          }
          return createWorkspaceResetPatch(path, s._persistenceError);
        });
        if (previousPath !== path) syncActiveCharacterFromSession(null);
        if (path) {
          void grantWorkspaceAssetScope(path);
          void get()._loadProjectConfig(path);
          void get()._ensureWorkspaceGitReady(path);
          if (!IS_LITE) void warmupLspForWorkspace(path, get().settings.lspDisabledFamilies);
        }
      },

      closeWorkspace: () => {
        // 关闭工作区即放弃进行中的回合：destroy() 内部先 cancel 再 reject
        // 全部 pending 请求并终止 Worker，避免被遗弃的 worker 继续消耗资源/
        // 阻止系统休眠状态正确释放。
        // 同时递增工作区身份令牌：在飞的 openWorkspace 加载（先加载后切换，
        // N12）完成后必须丢弃结果，否则关闭后旧工作区会被重新打开。
        leaveWorkspace(get);
        set(createWorkspaceResetPatch('', get()._persistenceError));
        syncActiveCharacterFromSession(null);
      },

      openWorkspace: async (requestedPath, { signal, scratchSessionId } = {}) => {
        const path = requestedPath.trim();
        const adopting = scratchSessionId !== undefined;
        // 重新选择当前项目也要撤销另一个在途打开，保留当前对话、草稿和队列。
        const workspaceSeq = ++openWorkspaceSeq;
        if (!path || signal?.aborted) return;
        const previous = get().workspacePath;
        const comparison = compareWorkspacePaths(previous, path);
        const same = typeof comparison === 'boolean' ? comparison : await comparison;
        const stillRequested = () => {
          const current = get();
          if (adopting && (current.workspacePath || current.activeSessionId !== scratchSessionId)) return false;
          return !signal?.aborted && workspaceSeq === openWorkspaceSeq && current.workspacePath === previous && (!same
            || (!current.sessions.length && !current._sessionInputState[''] && !current.isLoading && !current._restoringConversation));
        };
        if (!stillRequested()) return;

        // N12：先加载后切换——失效路径（目录被删除/移动）加载失败时，当前
        // 工作区必须保持原样，错误由调用方提示。旧实现先 closeWorkspace 再
        // 加载，失败不可恢复：静默落到空状态且把用户当前工作区一起关掉。
        // 加载成功后才关闭旧工作区并 set 新状态。

        // asset 协议 scope 默认为空（收紧后见 grant_workspace_asset_scope）：
        // 聊天图片/代码预览图片显示依赖该授权，必须在加载消息前完成，
        // 否则本次加载的图片回填会因 403 失败。幂等且去重，重复打开不重复授权。
        await grantWorkspaceAssetScope(path);
        if (!stillRequested()) return;
        const { history, revision, sessionTodoLists, legacyMessages } = await readWorkspaceHistory(path, !adopting, stillRequested);
        if (!stillRequested()) return;

        const adopted = adopting ? adoptScratchSessions(history, get(), activeWorkspaceRevision) : undefined;
        const { sessions, activeSessionId, messages } = adopted ?? history;
        const activeSession = sessions.find((session) => session.id === activeSessionId);
        if (activeSessionId && revision) {
          rememberLoadedMessageBatch(path, activeSessionId, messages.map(sanitizeMessageForPersistence), revision, activeSession, messages);
        }
        // A transient empty state would cancel the scratch session's pending attachment reads.
        leaveWorkspace(get);
        set({ ...createWorkspaceResetPatch(path, get()._persistenceError), ...history, ...adopted });
        syncActiveCharacterFromSession(activeSession?.activeCharacterId ?? null);
        restoreTodoListContexts(sessionTodoLists);

        if (sessions.length > 0) {
          const state = get();
          saveCurrentProjectState(legacyMessages
            ? { ...state, sessionMessages: { ...legacyMessages, ...adopted?.sessionMessages } }
            : state);
        }
        const openedRevision = activeWorkspaceRevision;
        // Only a committed selection may move the project to the front of recents.
        const noteRecent = async () => {
          if (!get().settingsLoaded || !get()._settingsPersistable) return;
          try {
            const recentWorkspaces = await updateRecentWorkspaces(
              () => get().settings.recentWorkspaces, { kind: 'open', path },
            );
            if (get()._settingsPersistable) set({ settings: { ...get().settings, recentWorkspaces } });
          } catch (error) {
            toast.error(recentWorkspaceError(get().settings.lang, path, error));
          }
        };
        await Promise.all([noteRecent(), get()._loadProjectConfig(path).then(() => {
          if (openedRevision !== activeWorkspaceRevision || get().workspacePath !== path) return;
          void get()._ensureWorkspaceGitReady(path);
          if (!IS_LITE) void warmupLspForWorkspace(path, get().settings.lspDisabledFamilies);
        })]);

      },

      ensureDefaultWorkspace: async ({ restoreLastSession = false } = {}) => {
        const previousWorkspace = get().workspacePath;
        const requestSequence = openWorkspaceSeq;
        const origin = activeWorkspaceRevision;
        const scratchSessionId = previousWorkspace || restoreLastSession ? undefined : get().activeSessionId;
        try {
          const result = await invoke<{ path: string }>('ensure_default_project');
          const path = result?.path?.trim();
          if (!path || openWorkspaceSeq !== requestSequence || get().workspacePath !== previousWorkspace) return null;
          await get().openWorkspace(path, { scratchSessionId });
          if (scratchSessionId !== undefined && get()._scratchOrigin !== origin) return null;
          return get().workspacePath === path ? path : null;
        } catch (err) {
          console.warn('[CodePapr] 创建默认项目失败:', err);
          return null;
        }
      },

      noteWorkspaceMutation: (paths, options) => {
        handleWorkspaceMutation({
          get,
          set,
          paths,
          scheduleDiagnostics: options?.scheduleDiagnostics ?? true,
          autoRepair: options?.autoRepair ?? (paths ?? []).length > 0,
        });
      },

      _loadProjectConfig: (path) => {
        if (!path || get().workspacePath !== path) return Promise.resolve();
        const workspaceSeq = activeWorkspaceRevision;
        const isCurrent = (): boolean => workspaceConfigReadiness === readiness &&
          workspaceSeq === activeWorkspaceRevision && get().workspacePath === path;
        const load = async () => {
          if (!isCurrent()) return;
          await ensureProjectAgentsFile(invoke, path, get().settings.lang).catch(() => undefined);
          if (!isCurrent()) return;
          await ensureDefaultSearchSkill(invoke, path, get().settings.lang).catch(() => undefined);
          if (!isCurrent()) return;
          const [rulesSection, skillDefinitions, agentDefinitions] = await Promise.all([
            loadProjectRulesSection(invoke, path, get().settings.lang).catch(() => ''),
            loadSkillDefinitions(invoke, path).catch(() => [] as SkillDefinition[]),
            loadAgentDefinitions(invoke, path).catch(() => [] as AgentDefinition[]),
          ]);
          if (!isCurrent()) return;

          const mergedAgents = mergeAgentDefinitions(BUILTIN_AGENTS, agentDefinitions);
          const { settings } = get();
          const customPrompts: Record<string, string> = {
            explore: settings.explorePrompt,
            scout: settings.scoutPrompt,
            mentor: settings.mentorPrompt,
          };
          for (const agent of mergedAgents) {
            const custom = customPrompts[agent.name];
            if (custom?.trim()) {
              agent.prompt = sanitizeAgentPrompt(custom.trim());
            }
          }
          const enabledSkillDefinitions = applySkillEnablement(skillDefinitions, get().skillEnabledById);
          set({
            ...invalidateProjectAgents(get, true),
            _projectRulesSection: rulesSection,
            _skillDefinitions: enabledSkillDefinitions,
            _agentDefinitions: mergedAgents,
          });
        };
        // A superseded read may never reply. Wake waiters so they can join its
        // replacement, without letting the late result replace newer rules.
        workspaceConfigReadiness?.supersede();
        let supersede!: () => void;
        const replaced = new Promise<void>(resolve => { supersede = resolve; });
        const readiness = {
          workspaceSeq,
          path,
          supersede,
          promise: Promise.race([Promise.resolve().then(load), replaced]).finally(() => {
            if (workspaceConfigReadiness === readiness) workspaceConfigReadiness = null;
          }),
        };
        workspaceConfigReadiness = readiness;
        return readiness.promise;
      },

      _ensureWorkspaceGitReady: createCheckpointLoader(get, set),

      setSkillEnabledState: (skillId, enabled) => {
        const normalizedSkillId = skillId.trim();
        if (!normalizedSkillId) {
          return;
        }

        const agents = invalidateProjectAgents(get);
        set((state) => {
          const skillEnabledById = { ...state.skillEnabledById };
          if (enabled === null || enabled) {
            delete skillEnabledById[normalizedSkillId];
          } else {
            skillEnabledById[normalizedSkillId] = false;
          }

          return {
            skillEnabledById,
            _skillDefinitions: state._skillDefinitions.map((skill) =>
              skill.id === normalizedSkillId ? { ...skill, enabled: enabled !== false } : skill
            ),
            ...agents,
          };
        });

        saveCurrentProjectState(get());
      },

      setSessionInputState: (sessionId, state) => {
        set((s) => ({
          _sessionInputState: { ...s._sessionInputState, [sessionId]: state },
        }));
      },

      computeContextSnapshot: async () => {
        const { workspacePath, activeSessionId, sessionMessages, sessions, settings, _currentMode: mode } = get();
        if (!activeSessionId || !workspacePath) return;
        const workspaceSeq = activeWorkspaceRevision;
        const isCurrent = () => workspaceSeq === activeWorkspaceRevision && get().workspacePath === workspacePath
          && get().activeSessionId === activeSessionId;
        const readMemory = createSessionProjectMemoryReader(workspacePath, activeSessionId);
        const normalizedSettings = normalizeSettings(settings);
        const characterPrompt = captureSessionCharacterPrompt(normalizedSettings, sessions, activeSessionId, mode);
        // 读前排空挂起保存：surface 缓存由保存流程（maintainContextSurface）
        // 维护，未落库时水合会拿到过期节点，Inspector 与实际重建上下文不一致。
        await waitForPendingProjectStateSave(workspacePath);
        if (!isCurrent()) return;
        await pendingProjectConfig(workspacePath, workspaceSeq);
        if (!isCurrent()) return;
        const messages = sessionMessages[activeSessionId] ?? [];
        const rulesSection = get()._projectRulesSection;
        const skillDefinitions = get()._skillDefinitions;
        const agentDefinitions = get()._agentDefinitions;

        const memorySection = normalizedSettings.agentToolProfile === 'minimal' || characterPrompt?.roleplay
          ? undefined
          : await readMemory();
        if (!isCurrent()) return;

        let mcpToolDefinitions: IToolDefinition[] = [];
        let mcpToolMappings: Array<{ serverId: string; toolName: string; displayName: string }> = [];
        if (normalizedSettings.agentToolProfile !== 'minimal' && normalizedSettings.mcp.enabled && normalizedSettings.mcp.exposeTools) {
          try {
            const loadedMcpTools = await loadMcpToolDefinitions(normalizedSettings.mcp);
            mcpToolDefinitions = loadedMcpTools.definitions;
            mcpToolMappings = loadedMcpTools.toolMappings;
          } catch {
            // MCP 工具发现失败：跳过
          }
        }

        const runtimeSystemPrompt = buildAgentRuntimeSystemPrompt(
          normalizedSettings,
          mode,
          workspacePath,
          rulesSection,
          { agentDefinitions }
        );
        const sessionBootstrapPrompt = buildAgentSessionBootstrapPrompt(
          normalizedSettings,
          workspacePath,
          skillDefinitions,
          memorySection,
          undefined,
          mode,
          characterPrompt,
        );

        // 与真实 agent 重建对齐：surface 节点水合 + 冻结 prune 参数，
        // 避免 Inspector 按全量 archive / 当前 settings 偏离实际请求上下文。
        let contextMessages = messages;
        try {
          const hydrated = await hydrateSessionContext(
            workspacePath,
            activeSessionId,
            messages
          );
          contextMessages = hydrated.messages as UIMessage[];
        } catch {
          // surface 读取失败 → 沿用全量数组（与 sendMessage 重建兜底一致）。
        }

        const parts = buildAgentSessionParts(
          normalizedSettings,
          activeSessionId,
          workspacePath,
          contextMessages,
          { systemPrompt: runtimeSystemPrompt },
          {
            mcpToolDefinitions,
            mcpToolMappings,
            rulesSection,
            memorySection,
            customPrompt: normalizedSettings.systemPrompt,
            lang: normalizedSettings.lang,
            mode,
            skillDefinitions,
            agentDefinitions,
            sessionBootstrapPrompt,
            onWorkspaceMutated: () => {},
          }
        );

        const snapshot = buildContextSnapshot(
          {
            model: parts.model,
            messages: [...parts.prefix.toMessageArray(), ...parts.log.toMessageArray()],
            tools: [...parts.prefix.getToolDefinitions()],
          },
          0
        );

        // PR1：Context Inspector 观测数据（ADR-001/005）——current generation、
        // 最新 compaction、checkpoint 来源区间、surface 节点统计。
        try {
          const surface = await getContextSurfaceCached(workspacePath, activeSessionId);
          const compactions = surface
            ? await loadContextCompactions(workspacePath, activeSessionId, 1)
            : [];
          const latest = compactions[0] ?? null;
          snapshot.contextSurface = {
            generation: surface?.generation ?? null,
            nodeCount: surface?.nodes.length ?? 0,
            nodeKinds: (surface?.nodes ?? []).reduce<Record<string, number>>((acc, node) => {
              acc[node.nodeKind] = (acc[node.nodeKind] ?? 0) + 1;
              return acc;
            }, {}),
            latestCompaction: latest
              ? {
                  id: latest.id,
                  status: latest.status,
                  trigger: latest.trigger,
                  sourceGeneration: latest.sourceGeneration,
                  targetGeneration: latest.targetGeneration,
                  checkpointMessageId: latest.checkpointMessageId,
                  sourceStartMessageId: latest.sourceStartMessageId,
                  sourceEndMessageId: latest.sourceEndMessageId,
                  retainedTailStartMessageId: latest.retainedTailStartMessageId,
                  sourceMessageCount: latest.sourceMessageCount,
                  retainedMessageCount: latest.retainedMessageCount,
                  estimatedTokensBefore: latest.estimatedTokensBefore,
                  estimatedTokensAfter: latest.estimatedTokensAfter,
                  summaryMode: latest.summaryMode,
                  summaryModel: latest.summaryModel,
                  createdAt: latest.createdAt,
                  completedAt: latest.completedAt,
                }
              : null,
          };
        } catch {
          // surface 观测失败不阻塞上下文快照
        }

        if (isCurrent()) {
          set({ _latestContextSnapshot: { sessionId: activeSessionId, snapshot } });
        }
      },

      ensureAgentForApp: () => {
        const scopeKey = appAgentScopeKey(get);
        if (appAgentEnsureInFlight?.scopeKey === scopeKey) return appAgentEnsureInFlight.promise;
        const initialization: AppAgentInitialization = {
          scopeKey,
          promise: Promise.resolve().then(() => ensureAgentForAppInternal(get, set, initialization)).finally(() => {
            if (appAgentEnsureInFlight === initialization) appAgentEnsureInFlight = null;
          }),
        };
        appAgentEnsureInFlight = initialization;
        return initialization.promise;
      },

      setShowSettings: (v) => set({ showSettings: v }),
      setProjectGraphLoading: (loading, phase) =>
        set({ projectGraphLoading: loading, projectGraphPhase: phase ?? null }),

      newSession: () => {
        const { settings } = get();
        const normalizedSettings = normalizeSettings(settings);
        const id = createId();
        const now = Date.now();
        const meta: SessionMeta = {
          id,
          name: getTranslation(normalizedSettings.lang).newTask,
          provider: resolveProviderName(normalizedSettings),
          model: normalizedSettings.model,
          createdAt: now,
          updatedAt: now,
          activeCharacterId: null,
        };
        // N7：新建任务不得静默杀掉运行中的回合（agent 绑定运行会话 A，
        // 新建后 activeSessionId 变更，下一条消息由复用检查自动重建）。
        const turnRunning = get().isLoading;
        if (!turnRunning) {
          disposeAgentHandle(get);
        }
        set((s) => ({
          sessions: [meta, ...s.sessions],
          _sessionInputState: bindInitialDraft(s, id),
          activeSessionId: id,
          messages: [],
          sessionMessagesLoading: false,
          sessionMessages: {
            ...s.sessionMessages,
            [id]: [],
          },
          conversationStats: createEmptyConversationStats(),
          sessionConversationStats: {
            ...s.sessionConversationStats,
            [id]: createEmptyConversationStats(),
          },
          _agent: turnRunning ? s._agent : null,
          _agentModel: turnRunning ? s._agentModel : null,
          _agentPromptKey: turnRunning ? s._agentPromptKey : null,
          _agentSessionId: turnRunning ? s._agentSessionId : null,
          _latestContextSnapshot: null,
          _sessionLru: [id, ...s._sessionLru.filter((x) => x !== id)],
        }));
        evictSessionMessageCache(get, set, [id]);
        saveCurrentProjectState(get());
        syncActiveCharacterFromSession(null);
      },

      selectSession: (id) => {
        const { sessions, activeSessionId, sessionConversationStats, workspacePath, loadingSessionId } = get();
        if (id === activeSessionId) return;
        const meta = sessions.find((s) => s.id === id);
        if (!meta) return;

        // 离开的会话若正在执行，保留 agent 句柄（回合继续、可取消）。N7：
        // 运行中的回合与用户正在查看哪个会话无关——只要某会话仍在执行
        // （loadingSessionId 非空），agent 就必须保留。旧实现只保留「当前或
        // 目标会话正在执行」的情况，A 运行→切 B→切 C 时把 A 的 agent 销毁，
        // A 的回合被静默终止。其余情况（无回合运行）清空并销毁，由下次发送重建。
        const keepAgent = loadingSessionId !== null;
        if (!keepAgent) {
          disposeAgentHandle(get);
        }

        // 选择与加载状态一次发布，订阅者不能在此窗口向空历史发消息。
        const cached = get().sessionMessages[id];
        set((s) => ({
          activeSessionId: id,
          messages: cached ?? [],
          sessionMessagesLoading: !cached,
          conversationStats: getSessionConversationStats(sessionConversationStats, id),
          _agent: keepAgent ? s._agent : null,
          _agentModel: keepAgent ? s._agentModel : null,
          _agentPromptKey: keepAgent ? s._agentPromptKey : null,
          _agentSessionId: keepAgent ? s._agentSessionId : null,
          _sessionLru: [id, ...s._sessionLru.filter((x) => x !== id)],
        }));
        syncActiveCharacterFromSession(meta.activeCharacterId ?? null);

        if (cached) {
          const isCurrent = beginHistoryRead(get, workspacePath, id);
          saveCurrentProjectState(get());
          const unresolved = collectUnresolvedImagePaths(cached);
          if (unresolved.length > 0 && workspacePath) {
            void (async () => {
              const dataByPath = await loadChatImageData(workspacePath, unresolved, isCurrent);
              if (dataByPath.size === 0 || !isCurrent()) return;
              const current = get();
              // 竞态守卫：回填期间离开的会话可能仍在流式输出（keepAgent 保留
              // agent），sessionMessages[id] 已被并发回合更新。用「当前」数组
              // 合并图片数据，而不是用选中时刻的快照整体覆盖——后者会丢弃
              // 回填期间追加/更新的消息。
              const currentMessages = current.sessionMessages[id];
              if (!currentMessages) return;
              const hydrated = applyImageDataToMessages(currentMessages, dataByPath);
              if (hydrated === currentMessages) return;
              set((s) => ({
                messages: s.activeSessionId === id ? hydrated : s.messages,
                sessionMessages: { ...s.sessionMessages, [id]: hydrated },
              }));
            })();
          }
          return;
        }

        void loadSelectedSessionHistory(get, set, workspacePath, id);
        // 消息由 SQLite 加载，无需回写。立即保存用户切换到的会话。
        saveCurrentProjectState(get());
      },

      retryLoadSessionMessages: async (): Promise<boolean> => {
        const { workspacePath, activeSessionId, sessionMessagesLoading, _messageLoadFailedSessions } = get();
        if (!workspacePath || !activeSessionId || sessionMessagesLoading) return false;
        if (!_messageLoadFailedSessions[activeSessionId]) return true;
        set({ sessionMessagesLoading: true });
        const loaded = await loadSelectedSessionHistory(get, set, workspacePath, activeSessionId);
        if (loaded) saveCurrentProjectState(get());
        return loaded;
      },

      deleteSession: (id) => {
        const session = get().sessions.find((item) => item.id === id);
        if (!session) return;
        const onDeleteFailure = prepareSessionRollback(get, set, session);
        detachSessionFromUi(get, set, id);
        saveCurrentProjectState(get(), { purgeDeletedContent: true, deletedSession: session, onDeleteFailure });
      },

      archiveSession: (id) => {
        const running = get();
        const session = running.sessions.find((item) => item.id === id);
        if (!session) return;
        const archived = { ...session, archivedAt: Date.now() };
        // 回合被归档时不会再走正常结束逻辑。先按原会话入队输出，再归档。
        if (running.loadingSessionId === id) void flushPendingConversationState();
        const workspaceSeq = activeWorkspaceRevision;
        const { workspacePath } = running;
        if (workspacePath) {
          const rollback = prepareSessionRollback(get, set, session, archived);
          void enqueueProjectStateSave(workspacePath, () => {
            if (running._saveBaseline.writes.errors.getState().has(id)) {
              throw new Error(getTranslation(running.settings.lang).sessionSaveFailed);
            }
            return archiveSessionById(workspacePath, id);
          }).catch((err) => {
            if (workspaceSeq !== activeWorkspaceRevision || get().workspacePath !== workspacePath) return;
            if (String(err).includes('session-not-found')) {
              const current = get();
              if (!current.archivedSessions.includes(archived) || current.sessions.some(s => s.id === id)) return;
              const local = running.sessionMessages[id] || running.activeSessionId === id ||
                running.loadingSessionId === id || running._sessionInputState[id] || running.queuedMessages[id]?.length ||
                running._messageLoadFailedSessions[id] || running._pendingRestoreUndos.some(entry => entry.sessionId === id);
              if (local) {
                // Keep local work available for copying, without immediately
                // writing it back into a session that may have been deleted.
                if (!rollback(false)) return;
                invalidateMessageBatchHash(workspacePath, id);
                running._saveBaseline.writes.reject(id, 'session-history-conflict');
              } else {
                archivedSessionsLoadSeq += 1;
                set({ archivedSessions: current.archivedSessions.filter(item => item !== archived) });
              }
              const lang = current.settings.lang;
              const missing = lang === 'en' ? 'Could not archive this session. No saved copy was found.'
                : lang === 'zh-TW' ? '找不到此會話的儲存記錄，無法歸檔。' : '找不到此会话的保存记录，无法归档。';
              toast.error(local ? [missing, getTranslation(lang).sessionSaveRecovery].join(lang === 'en' ? ' ' : '') : missing);
              return;
            }
            rollback();
            const message = `${getTranslation(get().settings.lang).archiveFailed}：${
              err instanceof Error ? err.message : String(err)
            }`;
            toast.error(message);
          });
        }
        archivedSessionsLoadSeq += 1;
        detachSessionFromUi(get, set, id, true);
        set((s) => ({
          archivedSessions: [
            archived,
            ...s.archivedSessions.filter((item) => item.id !== id),
          ],
        }));
        saveCurrentProjectState(get());
      },

      loadArchivedSessions: async () => {
        const path = get().workspacePath;
        const workspaceSeq = activeWorkspaceRevision;
        const loadSeq = ++archivedSessionsLoadSeq;
        const isCurrent = () => loadSeq === archivedSessionsLoadSeq
          && workspaceSeq === activeWorkspaceRevision && get().workspacePath === path;
        if (!path) {
          set({ archivedSessions: [] });
          return true;
        }
        try {
          await waitForPendingProjectStateSave(path);
          if (!isCurrent()) return true;
          const list = await loadLegacySessionBindings(path, await loadArchivedSessionsFromDb(path));
          if (!isCurrent()) return true;
          set({ archivedSessions: normalizeSessionMetaList(list) });
          return true;
        } catch (err) {
          if (!isCurrent()) return true;
          console.warn(
            '[CodePapr] 加载归档会话失败:',
            err instanceof Error ? err.message : err
          );
          return false;
        }
      },

      restoreArchivedSession: async (id) => {
        const path = get().workspacePath;
        const workspaceSeq = activeWorkspaceRevision;
        const archived = get().archivedSessions.find((item) => item.id === id);
        const lastKnown = archived && { ...archived, archivedAt: null, archivedRevision: undefined, updatedAt: Date.now() };
        const isCurrent = () => workspaceSeq === activeWorkspaceRevision && get().workspacePath === path
          && (!archived || get().archivedSessions.some((item) => item.id === id && item.createdAt === archived.createdAt
            && (!archived.archivedRevision || item.archivedRevision === archived.archivedRevision)));
        let restored: ProjectSessionMeta | undefined;
        if (path) {
          try {
            restored = await enqueueProjectStateSave(path, async () => {
              if (!isCurrent()) return undefined;
              await restoreSessionById(path, id);
              if (!isCurrent()) return undefined;
              let list: ProjectSessionMeta[];
              try {
                list = await loadSessions(path);
              } catch (error) {
                // The write already succeeded. Keep the row visible without
                // inventing an empty history. Selection loads it with its revision.
                if (!isCurrent()) return undefined;
                if (!lastKnown) throw error;
                const lang = get().settings.lang;
                toast.warning(lang === 'en'
                  ? 'Session restored. Could not refresh its details. The sidebar shows its last known name.'
                  : lang === 'zh-TW' ? '會話已恢復。詳細資料暫時無法更新，側邊欄保留原名稱。'
                  : '会话已恢复。暂时无法刷新详情，侧栏保留原名称。');
                return lastKnown;
              }
              // Older hosts acknowledged a restore even when another window
              // had already removed its row.
              const row = list.find(session => session.id === id);
              if (!row) throw new Error('session-not-found');
              return (await loadLegacySessionBindings(path, [row]))[0];
            });
          } catch (err) {
            if (!isCurrent()) return;
            const detail = err instanceof Error ? err.message : String(err);
            const lang = get().settings.lang;
            if (detail.includes('session-not-found')) {
              toast.error(lang === 'en' ? 'Could not restore this session. It is no longer available.'
                : lang === 'zh-TW' ? '無法恢復會話。此會話已不存在。' : '无法恢复会话。此会话已不存在。');
              await get().loadArchivedSessions();
              return;
            }
            toast.error(`${getTranslation(lang).restoreFailed}：${detail}`);
            return;
          }
        } else {
          restored = lastKnown;
        }
        if (!isCurrent() || !restored) return;
        const session = restored;
        archivedSessionsLoadSeq += 1;
        set((s) => ({
          sessions: normalizeSessionMetaList([session, ...s.sessions.filter((item) => item.id !== id)]),
          archivedSessions: s.archivedSessions.filter((item) => item.id !== id),
        }));
        if (get().activeSessionId === id) {
          syncActiveCharacterFromSession(session.activeCharacterId);
        }
      },

      deleteArchivedSession: (id) => {
        const running = get();
        if (running.sessions.some((item) => item.id === id)) return;
        const session = running.archivedSessions.find((item) => item.id === id);
        if (!session) return;
        const onDeleteFailure = prepareSessionRollback(get, set, session);
        archivedSessionsLoadSeq += 1;
        detachSessionFromUi(get, set, id);
        set((s) => ({ archivedSessions: s.archivedSessions.filter((item) => item.id !== id) }));
        saveCurrentProjectState(get(), { purgeDeletedContent: true, deletedSession: session, onDeleteFailure });
      },

      clearMessages: () => {
        // N7：不得静默杀掉运行中的回合——disposeAgentHandle 会以
        // AgentDestroyedError 终止在飞回合；清空运行中会话的消息也会让
        // 回合的消息写入落在空视图上。与 newSession/setSettings/selectSession
        // 的回合守卫保持一致。
        if (get().isLoading || get().sessionMessagesLoading || get()._restoringConversation) return;
        const sessionId = get().activeSessionId;
        if (sessionId && get()._messageLoadFailedSessions[sessionId]) return;
        if (sessionId) resetTodoListContext(sessionId);
        disposeAgentHandle(get);
        // surface 内存缓存失效：消息已清空，缓存的 surface 节点全部脱节。
        if (sessionId && get().workspacePath) {
          forgetContextSurface(get().workspacePath, sessionId);
        }
        set((s) => ({
          messages: [],
          _sessionInputState: clearQuestionDraft(s, sessionId),
          sessionMessages: s.activeSessionId
            ? {
                ...s.sessionMessages,
                [s.activeSessionId]: [],
              }
            : s.sessionMessages,
          sessionConversationStats: s.activeSessionId
            ? {
                ...s.sessionConversationStats,
                [s.activeSessionId]: createEmptyConversationStats(),
              }
            : s.sessionConversationStats,
          conversationStats: s.activeSessionId ? createEmptyConversationStats() : s.conversationStats,
          _taskChecklists: s.activeSessionId
            ? { ...s._taskChecklists, [s.activeSessionId]: null }
            : s._taskChecklists,
          // 只清当前会话的 checkpoint 锚点：其他会话的历史锚点（resetToMessage
          // 依赖）必须保留——旧实现整体置 {} 会丢光所有会话的回滚点。
          _messageCheckpoints: s.activeSessionId
            ? Object.fromEntries(
                Object.entries(s._messageCheckpoints).filter(
                  ([, entry]) => entry.sessionId !== s.activeSessionId
                )
              )
            : s._messageCheckpoints,
          // 清空会话会删掉该会话全部 checkpoint timeline 记录（含待撤销重置
          // 截掉的那些）——归属该会话的撤销条目失去持久化基础，一并失效。
          _pendingRestoreUndos: s._pendingRestoreUndos.filter(
            (entry) => entry.sessionId !== sessionId
          ),
          _agent: null,
          _agentModel: null,
          _agentPromptKey: null,
          _agentSessionId: null,
          _checkpointSeq: 0,
          _turnSeq: 0,
          _checkpointError: null,
          _latestContextSnapshot: null,
        }));
        saveCurrentProjectState(get(), {
          purgeDeletedContent: true, restoreSessionId: sessionId ?? undefined, clearedSessionId: sessionId ?? undefined,
        });
      },

      ...createConversationRestoreActions(get, set, () => activeWorkspaceRevision),

      setProjectDiagnosticsReport: (report) => {
        set({ projectDiagnosticsReport: report });
        saveCurrentProjectState(get());
      },

      setPersistenceError: (message) => {
        set({ _persistenceError: message });
      },

      refreshProjectDiagnostics: async () => {
        const revision = activeWorkspaceRevision;
        const request = ++diagnosticsRequestSeq;
        const workspacePath = get().workspacePath.trim();
        if (!workspacePath) {
          get().setProjectDiagnosticsReport(null);
          return null;
        }

        const report = await runProjectDiagnostics(workspacePath, invoke);
        if (revision !== activeWorkspaceRevision || request !== diagnosticsRequestSeq ||
            get().workspacePath.trim() !== workspacePath) return null;
        get().setProjectDiagnosticsReport(report);
        return report;
      },

      cancelMessage: () => {
        const { isLoading, loadingSessionId } = get();

        // 验收命令与验证子代理通过目标循环的信号取消，主模型只取消这个会话。
        useGoalStore.getState().abortGoal();

        if (!isLoading) return;
        if (loadingSessionId) get().setQueuePaused(loadingSessionId, true);

        // N11：agent 创建前的前置 await 阶段（MCP 发现/图缓存等，可达数十
        // 秒）没有在飞的 agent 请求可取消——记录停止请求序号，sendMessage
        // 的前置 await 检查到变化即抛 AbortError 终止回合。
        set({ _stopRequestedSeq: get()._stopRequestedSeq + 1 });

        cancelSessionAndInvalidate(get, set);

        finishCancelledTurn(set, loadingSessionId);
        saveCurrentProjectState(get());
      },

      ...createQueuedTurnActions(get, set, store.subscribe, () => activeWorkspaceRevision),

      requestChatScrollToMessage: (messageId: string) => {
        if (!messageId) return;
        set((s) => ({
          _pendingChatJump: { messageId, workspacePath: s.workspacePath, sessionId: s.activeSessionId },
        }));
      },

      requestSelectWorkspaceFile: (path: string, line?: number) => {
        if (!path.trim()) return;
        set({ _pendingSelectLocation: { workspacePath: get().workspacePath, path, line } });
      },

      sendMessage: createSendMessage(set, get, store.subscribe, {
        getWorkspaceRevision: () => activeWorkspaceRevision,
        getAgentConfigRevision: () => agentConfigRevision,
        pendingProjectConfig,
      }),
    }));

setMcpSettingsResolver(() => useAgentStore.getState().settings.mcp);

/** 切换项目或退出前，写入仍在节流窗口内的清单和流式回复，不回写空白或未加载的项目。 */
export async function flushPendingConversationState(): Promise<void> {
  const todoSave = flushPendingTodoPersist();
  if (todoSave) return todoSave;
  const state = useAgentStore.getState();
  const id = state.loadingSessionId;
  if (!state.workspacePath) return;
  const streaming = state.isLoading && id && state.sessionMessages[id]?.length && !state._messageLoadFailedSessions[id];
  if (streaming || state._saveBaseline.writes.errors.getState().size) await saveCurrentProjectState(state);
}

// 回合进行中阻止系统空闲休眠：macOS 休眠/唤醒循环会让 WKWebView 静默杀掉
// Agent Worker，导致回合丢失（见 power.rs）。isLoading 覆盖普通回合、Goal
// 循环与后台修复流；App Agent 运行在 usePaprBridge 中单独持有。
let sleepBlockHeld = false;
useAgentStore.subscribe((state, prevState) => {
  if (state.isLoading === prevState.isLoading) return;
  if (state.isLoading && !sleepBlockHeld) {
    sleepBlockHeld = true;
    void acquireSleepPrevention();
  } else if (!state.isLoading && sleepBlockHeld) {
    sleepBlockHeld = false;
    void releaseSleepPrevention();
  }
});
