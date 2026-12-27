import { invoke } from '@tauri-apps/api/core';
import { sortedStringify } from '@codepapr/common';
import { describeBatch } from './messageBatchDigest';
import { workspacePathKey, workspaceQueueKey } from './workspaceIdentity';
import type { QuestionData } from '@codepapr/types';
import type { ProjectDiagnosticsReport } from './projectDiagnostics';
import type { ContextCheckpointPayload } from './contextCompaction';

interface ProjectSaveTail {
  done: Promise<unknown>;
  turnReady?: Promise<void>;
}
const projectStateSaveTails = new Map<string, ProjectSaveTail>();
function messageBatchKey(path: string, sessionId: string) {
  return JSON.stringify([workspacePathKey(path.trim()), sessionId]);
}

interface MessageBatchBaseline {
  hash?: string | Promise<string>;
  revision?: string;
  sessionJson?: string;
}
const persistedMessageBatches = new Map<string, MessageBatchBaseline>();

interface ProjectStateStorageResult {
  stateJson: string | null;
  dbPath: string;
}

export interface SaveProjectStateOptions {
  purgeDeletedContent?: boolean;
}

export interface ProjectSessionMeta {
  id: string;
  name: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt?: number;
  activeCharacterId?: string | null;
  /** Millis since epoch when archived. Missing/null means the session is active. */
  archivedAt?: number | null;
  archivedRevision?: string;
}

export interface ProjectMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  workMode?: 'agent' | 'plan' | 'ask' | 'app';
  content: string;
  promptContent?: string;
  reasoningContent?: string;
  displayReasoningContent?: string;
  /** Restored from the messages.extras column; needed to rebuild compacted
   *  history and context membership byte-identically (see db/mod.rs). */
  synthetic?: boolean;
  hidden?: boolean;
  carryForwardInContext?: boolean;
  contextCheckpoint?: ContextCheckpointPayload;
  question?: QuestionData;
  questionAnswered?: boolean;
  timestamp: number;
  /** assistant 消息的 LLM 生成耗时（毫秒），经 messages.extras 持久化 */
  durationMs?: number;
  /** 用户消息上的文本附件名（不含内容），经 messages.extras 持久化 */
  attachedFiles?: Array<{ name: string; size: number }>;
  /** 用户消息图片的落盘引用（base64 不落库，加载后按 path 回填 data），
   *  经 messages.extras 持久化。无 path 的图片不会被持久化。 */
  images?: Array<{ mediaType: string; data: string; path?: string }>;
}

export interface ProjectCumulativeStats {
  totalCacheRead: number;
  totalCacheCreation: number;
  totalInput: number;
  totalOutput: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  rounds: number;
}

export interface ProjectModelTierStats {
  totalCacheRead: number;
  totalCacheCreation: number;
  totalInput: number;
  totalOutput: number;
  promptCacheHitTokens: number;
  promptCacheMissTokens: number;
  calls: number;
  rounds: number;
  modelRuntimeMs?: number;
  toolRuntimeMs?: number;
}

export interface ProjectConversationStats {
  primary: ProjectModelTierStats;
  fast: ProjectModelTierStats;
  mentor: ProjectModelTierStats;
  /** Agent 实际执行时长（墙钟，毫秒）。旧数据缺失该字段 → 触发回填。 */
  runtimeMs?: number;
}

export interface ProjectStateSnapshot {
  version: 1;
  sessions: ProjectSessionMeta[];
  activeSessionId: string | null;
  sessionMessages: Record<string, ProjectMessage[]>;
  skillEnabledById?: Record<string, boolean>;
  sessionTodoLists?: Record<string, unknown>;
  cumulativeStats?: ProjectCumulativeStats;
  sessionCumulativeStats?: Record<string, ProjectCumulativeStats>;
  conversationStats?: ProjectConversationStats;
  sessionConversationStats?: Record<string, ProjectConversationStats>;
  projectDiagnosticsReport: ProjectDiagnosticsReport | null;
  messageCheckpoints?: Record<string, string>;
  updatedAt: number;
}

const EMPTY_STATS: ProjectCumulativeStats = {
  totalCacheRead: 0,
  totalCacheCreation: 0,
  totalInput: 0,
  totalOutput: 0,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: 0,
  rounds: 0,
};

const EMPTY_MODEL_TIER_STATS: ProjectModelTierStats = {
  totalCacheRead: 0,
  totalCacheCreation: 0,
  totalInput: 0,
  totalOutput: 0,
  promptCacheHitTokens: 0,
  promptCacheMissTokens: 0,
  calls: 0,
  rounds: 0,
};

const EMPTY_CONVERSATION_STATS: ProjectConversationStats = {
  primary: { ...EMPTY_MODEL_TIER_STATS },
  fast: { ...EMPTY_MODEL_TIER_STATS },
  mentor: { ...EMPTY_MODEL_TIER_STATS },
};

export function createEmptyProjectState(): ProjectStateSnapshot {
  return {
    version: 1,
    sessions: [],
    activeSessionId: null,
    sessionMessages: {},
    skillEnabledById: {},
    sessionTodoLists: {},
    cumulativeStats: { ...EMPTY_STATS },
    sessionCumulativeStats: {},
    conversationStats: { ...EMPTY_CONVERSATION_STATS },
    sessionConversationStats: {},
    projectDiagnosticsReport: null,
    messageCheckpoints: {},
    updatedAt: Date.now(),
  };
}

export function enqueueProjectStateSave<T>(
  workspacePath: string,
  writer: () => Promise<T>,
  turnReady?: Promise<void>,
): Promise<T> {
  const key = workspaceQueueKey(workspacePath.trim());
  const previous = projectStateSaveTails.get(key)?.done ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(writer);

  const tail = { done: next, turnReady };
  projectStateSaveTails.set(key, tail);
  const finish = () => {
    if (projectStateSaveTails.get(key) === tail) projectStateSaveTails.delete(key);
  };
  void next.then(finish, finish);

  return next;
}

/** 等待指定工作区挂起的项目状态保存队列排空（读前刷新，避免读到旧数据）。
 *  openWorkspace 等读路径必须先调用它：A→B→A 快速切换时，A 的挂起保存
 *  尚未落库就读 A，会读到旧数据并回写覆盖新数据。 */
export async function waitForPendingProjectStateSave(
  workspacePath: string, until: 'complete' | 'turn' = 'complete',
): Promise<void> {
  const path = workspaceQueueKey(workspacePath.trim());
  for (;;) {
    const pending = projectStateSaveTails.get(path);
    if (!pending) return;
    const done = pending.done.catch(() => undefined);
    // Only sendMessage can proceed during its own legacy mirror. A newer
    // queued write must still run before we read the live history.
    if (until === 'turn' && pending.turnReady) {
      await Promise.race([pending.turnReady, done]);
      if (projectStateSaveTails.get(path) === pending) return;
    } else {
      await done;
    }
  }
}

/** 关闭窗口前，旧工作区和等候过程中追加的写入也需要落盘。各写入自行报告失败。 */
export async function waitForAllProjectStateSaves(): Promise<void> {
  while (projectStateSaveTails.size) {
    await Promise.allSettled(Array.from(projectStateSaveTails.values(), tail => tail.done));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function parseSkillEnabledById(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, boolean] => typeof entry[0] === 'string' && typeof entry[1] === 'boolean'
    )
  );
}

function parseProjectDiagnosticsReport(value: unknown): ProjectDiagnosticsReport | null {
  if (!isRecord(value)) {
    return null;
  }

  const overallStatus = value.overallStatus;
  const packageManager = value.packageManager;
  if (
    typeof value.available !== 'boolean' ||
    (packageManager !== null &&
      packageManager !== 'npm' &&
      packageManager !== 'pnpm' &&
      packageManager !== 'yarn' &&
      packageManager !== 'bun') ||
    (value.packageJsonPath !== null && typeof value.packageJsonPath !== 'string') ||
    typeof value.ranAt !== 'number' ||
    (overallStatus !== 'passed' &&
      overallStatus !== 'failed' &&
      overallStatus !== 'unavailable') ||
    !Array.isArray(value.stages)
  ) {
    return null;
  }

  // 阶段 id 不再限定 lint/typecheck：go-build/go-vet/cargo-check 等
  // 各语言阶段同样会被持久化，校验只保证通用字段形状。
  const stages = value.stages.filter((stage): stage is ProjectDiagnosticsReport['stages'][number] => {
    if (!isRecord(stage)) {
      return false;
    }

    return (
      typeof stage.id === 'string' &&
      typeof stage.scriptName === 'string' &&
      typeof stage.label === 'string' &&
      typeof stage.command === 'string' &&
      isStringArray(stage.args) &&
      typeof stage.fallback === 'boolean' &&
      typeof stage.success === 'boolean' &&
      (typeof stage.status === 'number' || stage.status === null) &&
      typeof stage.timedOut === 'boolean' &&
      typeof stage.stdout === 'string' &&
      typeof stage.stderr === 'string' &&
      typeof stage.excerpt === 'string'
    );
  });

  return {
    available: value.available,
    projectTypes: isStringArray(value.projectTypes)
      ? (value.projectTypes as ProjectDiagnosticsReport['projectTypes'])
      : [],
    primaryProjectType:
      typeof value.primaryProjectType === 'string'
        ? (value.primaryProjectType as ProjectDiagnosticsReport['primaryProjectType'])
        : null,
    packageManager: packageManager as ProjectDiagnosticsReport['packageManager'],
    packageJsonPath: value.packageJsonPath as ProjectDiagnosticsReport['packageJsonPath'],
    stages,
    ranAt: value.ranAt,
    overallStatus,
    message: typeof value.message === 'string' ? value.message : undefined,
  };
}

function parseModelTierStats(value: unknown): ProjectModelTierStats {
  if (!isRecord(value)) return { ...EMPTY_MODEL_TIER_STATS };
  return {
    totalCacheRead: typeof value.totalCacheRead === 'number' ? value.totalCacheRead : 0,
    totalCacheCreation: typeof value.totalCacheCreation === 'number' ? value.totalCacheCreation : 0,
    totalInput: typeof value.totalInput === 'number' ? value.totalInput : 0,
    totalOutput: typeof value.totalOutput === 'number' ? value.totalOutput : 0,
    promptCacheHitTokens: typeof value.promptCacheHitTokens === 'number' ? value.promptCacheHitTokens : 0,
    promptCacheMissTokens: typeof value.promptCacheMissTokens === 'number' ? value.promptCacheMissTokens : 0,
    calls: typeof value.calls === 'number' ? value.calls : 0,
    rounds: typeof value.rounds === 'number' ? value.rounds : 0,
    modelRuntimeMs: typeof value.modelRuntimeMs === 'number' ? value.modelRuntimeMs : undefined,
    toolRuntimeMs: typeof value.toolRuntimeMs === 'number' ? value.toolRuntimeMs : undefined,
  };
}

function parseConversationStats(value: unknown): ProjectConversationStats {
  if (!isRecord(value)) return { ...EMPTY_CONVERSATION_STATS };
  return {
    primary: parseModelTierStats(value.primary),
    fast: parseModelTierStats(value.fast),
    mentor: parseModelTierStats(value.mentor),
    runtimeMs: typeof value.runtimeMs === 'number' ? value.runtimeMs : undefined,
  };
}

function migrateCumulativeToConversationStats(cumulative: ProjectCumulativeStats): ProjectConversationStats {
  return {
    primary: {
      totalCacheRead: cumulative.totalCacheRead,
      totalCacheCreation: cumulative.totalCacheCreation,
      totalInput: cumulative.totalInput,
      totalOutput: cumulative.totalOutput,
      promptCacheHitTokens: cumulative.promptCacheHitTokens,
      promptCacheMissTokens: cumulative.promptCacheMissTokens,
      calls: cumulative.rounds,
      rounds: cumulative.rounds,
    },
    fast: { ...EMPTY_MODEL_TIER_STATS },
    mentor: { ...EMPTY_MODEL_TIER_STATS },
  };
}

function parseSessionConversationStats(
  newFormat: unknown,
  oldFormat: unknown
): Record<string, ProjectConversationStats> {
  if (newFormat && typeof newFormat === 'object' && !Array.isArray(newFormat)) {
    return Object.fromEntries(
      Object.entries(newFormat as Record<string, unknown>).map(([sessionId, value]) => [
        sessionId,
        parseConversationStats(value),
      ])
    );
  }

  if (oldFormat && typeof oldFormat === 'object' && !Array.isArray(oldFormat)) {
    return Object.fromEntries(
      Object.entries(oldFormat as Record<string, unknown>).map(([sessionId, value]) => [
        sessionId,
        migrateCumulativeToConversationStats({
          ...EMPTY_STATS,
          ...(typeof value === 'object' && value ? value : {}),
        }),
      ])
    );
  }

  return {};
}

function parseConversationStatsField(
  parsed: Partial<ProjectStateSnapshot>
): ProjectConversationStats {
  if (parsed.conversationStats) {
    return parseConversationStats(parsed.conversationStats);
  }
  const cumulative = parsed.cumulativeStats;
  if (cumulative) {
    return migrateCumulativeToConversationStats({
      ...EMPTY_STATS,
      ...cumulative,
    });
  }
  return { ...EMPTY_CONVERSATION_STATS };
}

function parseProjectState(raw: string | null): ProjectStateSnapshot {
  if (!raw) return createEmptyProjectState();

  try {
    const parsed = JSON.parse(raw) as Partial<ProjectStateSnapshot>;
    return {
      version: 1,
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      activeSessionId: typeof parsed.activeSessionId === 'string' ? parsed.activeSessionId : null,
      sessionMessages:
        parsed.sessionMessages && typeof parsed.sessionMessages === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.sessionMessages).filter(
                (entry): entry is [string, ProjectMessage[]] =>
                  typeof entry[0] === 'string' &&
                  Array.isArray(entry[1]) &&
                  entry[1].every((msg) => msg && typeof msg === 'object' && typeof msg.role === 'string' && typeof msg.content === 'string')
              )
            )
          : {},
      skillEnabledById: parseSkillEnabledById(parsed.skillEnabledById),
      sessionTodoLists:
        parsed.sessionTodoLists && typeof parsed.sessionTodoLists === 'object' && !Array.isArray(parsed.sessionTodoLists)
          ? parsed.sessionTodoLists as Record<string, unknown>
          : {},
      cumulativeStats: {
        ...EMPTY_STATS,
        ...(parsed.cumulativeStats ?? {}),
      },
      sessionCumulativeStats:
        parsed.sessionCumulativeStats && typeof parsed.sessionCumulativeStats === 'object'
          ? Object.fromEntries(
              Object.entries(parsed.sessionCumulativeStats).map(([sessionId, value]) => [
                sessionId,
                {
                  ...EMPTY_STATS,
                  ...(typeof value === 'object' && value ? value : {}),
                },
              ])
            )
          : {},
      conversationStats: parseConversationStatsField(parsed),
      sessionConversationStats: parseSessionConversationStats(
        parsed.sessionConversationStats,
        parsed.sessionCumulativeStats
      ),
      projectDiagnosticsReport: parseProjectDiagnosticsReport(parsed.projectDiagnosticsReport),
      messageCheckpoints:
        parsed.messageCheckpoints && typeof parsed.messageCheckpoints === 'object' && !Array.isArray(parsed.messageCheckpoints)
          ? Object.fromEntries(
              Object.entries(parsed.messageCheckpoints).filter(
                (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'
              )
            )
          : {},
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch (err) {
    console.warn(
      'Project state JSON is corrupted, resetting to empty state.',
      err instanceof Error ? err.message : err
    );
    return createEmptyProjectState();
  }
}

export async function ensureProjectStorage(workspacePath: string): Promise<void> {
  const normalizedWorkspacePath = workspacePath.trim();
  if (!normalizedWorkspacePath) return;

  await invoke<ProjectStateStorageResult>('load_project_state', {
    workspacePath: normalizedWorkspacePath,
  });
}

export async function loadProjectState(workspacePath: string): Promise<ProjectStateSnapshot> {
  const normalizedWorkspacePath = workspacePath.trim();
  await waitForPendingProjectStateSave(normalizedWorkspacePath);
  const result = await invoke<ProjectStateStorageResult>('load_project_state', {
    workspacePath: normalizedWorkspacePath,
  });
  return parseProjectState(result.stateJson);
}

export async function saveProjectState(workspacePath: string, state: ProjectStateSnapshot): Promise<void> {
  return saveProjectStateWithOptions(workspacePath, state);
}

async function saveProjectStateWithOptions(
  workspacePath: string,
  state: ProjectStateSnapshot,
  options: SaveProjectStateOptions = {}
): Promise<void> {
  const normalizedWorkspacePath = workspacePath.trim();
  if (!normalizedWorkspacePath) return;

  const serializedState = serializeProjectState(state);

  await enqueueProjectStateSave(normalizedWorkspacePath, async () => {
    await invokeProjectStateSave(normalizedWorkspacePath, serializedState, options);
  });
}

function serializeProjectState(state: ProjectStateSnapshot): string {
  return JSON.stringify({
    ...state,
    sessions: state.sessions.map(withoutSessionCharacterBinding),
    version: 1,
    updatedAt: Date.now(),
  });
}

async function invokeProjectStateSave(
  workspacePath: string,
  serializedState: string,
  options: SaveProjectStateOptions
): Promise<void> {
  await invoke('save_project_state', {
    workspacePath,
    stateJson: serializedState,
    purgeDeletedContent: options.purgeDeletedContent ?? false,
  });
}

export async function saveProjectStateWithPurge(
  workspacePath: string,
  state: ProjectStateSnapshot
): Promise<void> {
  await saveProjectStateWithOptions(workspacePath, state, { purgeDeletedContent: true });
}

export async function saveProjectStateDirect(
  workspacePath: string,
  state: ProjectStateSnapshot,
  options: SaveProjectStateOptions = {}
): Promise<void> {
  const normalizedWorkspacePath = workspacePath.trim();
  if (!normalizedWorkspacePath) return;
  const serializedState = serializeProjectState(state);
  await invokeProjectStateSave(normalizedWorkspacePath, serializedState, options);
}

export async function saveSession(workspacePath: string, session: ProjectSessionMeta): Promise<void> {
  await invoke('save_session', {
    workspacePath: workspacePath.trim(),
    sessionJson: JSON.stringify(withoutSessionCharacterBinding(session)),
  });
}

function withoutSessionCharacterBinding(session: ProjectSessionMeta): ProjectSessionMeta {
  const { activeCharacterId: _activeCharacterId, archivedRevision: _archivedRevision, ...metadata } = session;
  return metadata;
}

export async function setSessionCharacter(
  workspacePath: string,
  sessionId: string,
  expectedCreatedAt: number,
  characterId: string | null,
): Promise<void> {
  await invoke('set_session_character', {
    workspacePath: workspacePath.trim(), sessionId, expectedCreatedAt, characterId,
  });
}

export async function clearSessionCharacterBindings(workspacePath: string, characterId: string): Promise<void> {
  await invoke('clear_session_character_bindings', { workspacePath: workspacePath.trim(), characterId });
}

interface SessionListResult {
  sessionsJson: string;
  normalized?: boolean;
}

export async function loadSessions(workspacePath: string, onNormalized?: () => void): Promise<ProjectSessionMeta[]> {
  const result = await invoke<SessionListResult>('load_sessions', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.sessionsJson);
  if (!Array.isArray(parsed)) throw new Error('Invalid project session list');
  if (result.normalized) onNormalized?.();
  return parsed as ProjectSessionMeta[];
}

export async function loadArchivedSessions(workspacePath: string): Promise<ProjectSessionMeta[]> {
  const result = await invoke<SessionListResult>('load_archived_sessions', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.sessionsJson);
  if (!Array.isArray(parsed)) throw new Error('Invalid archived session list');
  return parsed as ProjectSessionMeta[];
}

export async function archiveSessionById(workspacePath: string, sessionId: string): Promise<void> {
  await invoke('archive_session', {
    workspacePath: workspacePath.trim(),
    sessionId,
  });
}

export async function restoreSessionById(workspacePath: string, sessionId: string): Promise<void> {
  await invoke('restore_session', {
    workspacePath: workspacePath.trim(),
    sessionId,
  });
}

export async function deleteSessionById(
  workspacePath: string,
  sessionId: string,
  guard: { createdAt: number; archived: boolean; expectedRevision: string | null; expectedRestoreRevision: string },
): Promise<string> {
  const result = await invoke<{ restoreRevision: string }>('delete_session', {
    workspacePath: workspacePath.trim(),
    sessionId, guard,
  });
  if (typeof result?.restoreRevision !== 'string') throw new Error('Missing session deletion acknowledgement');
  persistedMessageBatches.delete(messageBatchKey(workspacePath, sessionId));
  return result.restoreRevision;
}

export function rememberLoadedMessageBatch(
  workspacePath: string,
  sessionId: string,
  messages: readonly ProjectMessage[],
  revision: string,
  session?: ProjectSessionMeta,
  source: readonly ProjectMessage[] = messages,
): void {
  const key = messageBatchKey(workspacePath, sessionId);
  const batch = describeBatch(messages, source);
  persistedMessageBatches.set(key, {
    hash: batch instanceof Promise ? batch.then(({ hash }) => hash) : batch.hash, revision,
    sessionJson: session && JSON.stringify(withoutSessionCharacterBinding(session)),
  });
}

/** A missing row invalidates the local no-change shortcut. Preserve its old
 *  revision so a retry cannot recreate a session erased in another window. */
export function invalidateMessageBatchHash(workspacePath: string, sessionId: string): void {
  const baseline = persistedMessageBatches.get(messageBatchKey(workspacePath, sessionId));
  if (baseline) delete baseline.hash;
}

export function captureMessageBatchBaseline(workspacePath: string, sessionId: string): MessageBatchBaseline {
  const key = messageBatchKey(workspacePath, sessionId);
  let baseline = persistedMessageBatches.get(key);
  if (!baseline) {
    baseline = {};
    persistedMessageBatches.set(key, baseline);
  }
  return baseline;
}

export async function saveMessageBatch(
  workspacePath: string,
  session: ProjectSessionMeta,
  messages: ProjectMessage[],
  baseline = captureMessageBatchBaseline(workspacePath, session.id),
  restoreHistory?: { expectedRevision: string; value: string },
  source: readonly ProjectMessage[] = messages,
): Promise<{ revision: string; changed: boolean }> {
  const path = workspacePath.trim();
  const key = messageBatchKey(path, session.id);
  // An accepted reload starts a new baseline. Earlier queued snapshots may
  // advance their own baseline after a save, but cannot adopt a reload's token.
  if (persistedMessageBatches.get(key) !== baseline) throw new Error('session-history-conflict');
  const revisionBeforeDigest = baseline.revision;
  const sessionJson = JSON.stringify(withoutSessionCharacterBinding(session));
  const batch = describeBatch(messages, source, 'save');
  const { hash, canonical, json } = batch instanceof Promise ? await batch : batch;
  const previous = baseline.hash instanceof Promise ? await baseline.hash : baseline.hash;
  // Reloads or simultaneous writes can advance the baseline during a large digest.
  if (persistedMessageBatches.get(key) !== baseline || baseline.revision !== revisionBeforeDigest) {
    throw new Error('session-history-conflict');
  }
  if (!restoreHistory && baseline.revision && previous === hash) {
    // 元数据有独立的写路径，不能把另一个进程更新过的标题用旧副本反复覆盖。
    if (baseline.sessionJson !== undefined && baseline.sessionJson !== sessionJson) {
      await saveSession(path, session);
    }
    baseline.sessionJson = sessionJson;
    return { revision: baseline.revision, changed: false };
  }

  const result = await invoke<{ revision: string }>('save_message_batch', {
    workspacePath: path,
    sessionId: session.id,
    sessionJson,
    messagesJson: canonical ?? sortedStringify(JSON.parse(json)),
    expectedRevision: baseline.revision ?? null,
    ...(restoreHistory ? { restoreHistory } : {}),
  });
  const revision = result?.revision;
  if (typeof revision !== 'string' || !revision) throw new Error('Missing session history revision');
  baseline.revision = revision;
  baseline.hash = hash;
  baseline.sessionJson = sessionJson;
  return { revision, changed: true };
}

interface MessageListResult {
  messagesJson: string;
  revision: string | null;
}

export async function loadSessionMessages(
  workspacePath: string,
  sessionId: string
): Promise<{ messages: ProjectMessage[]; revision: string }> {
  const result = await invoke<MessageListResult>('load_session_messages', {
    workspacePath: workspacePath.trim(),
    sessionId,
  });
  const parsed: unknown = JSON.parse(result.messagesJson);
  if (!Array.isArray(parsed)) throw new Error('Invalid session message list');
  if (!result.revision) throw new Error('Session history is unavailable');
  return { messages: parsed as ProjectMessage[], revision: result.revision };
}

interface AllMessagesResult {
  messagesBySessionJson: string;
}

/** Load every session's messages in one IPC round-trip (vs. one per session).
 *  Returns a map of sessionId → messages. */
export async function loadAllSessionMessages(
  workspacePath: string
): Promise<Record<string, ProjectMessage[]>> {
  const result = await invoke<AllMessagesResult>('load_all_session_messages', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.messagesBySessionJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed as Record<string, ProjectMessage[]>;
}

export interface ToolUsageEntry {
  name: string;
  count: number;
  success: number;
  error: number;
}

interface ToolUsageResult {
  usageJson: string;
}

/** Aggregate tool invocation stats across all sessions in the backend (SQL
 *  scan of the tool_invocations column), so the UI does not need every
 *  session's messages resident in memory. */
export async function aggregateToolUsageInDb(
  workspacePath: string
): Promise<ToolUsageEntry[]> {
  const result = await invoke<ToolUsageResult>('aggregate_tool_usage', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.usageJson);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is ToolUsageEntry =>
      !!entry &&
      typeof entry === 'object' &&
      typeof (entry as ToolUsageEntry).name === 'string' &&
      typeof (entry as ToolUsageEntry).count === 'number'
  );
}

interface SessionRuntimeResult {
  runtimeJson: string;
}

/** Aggregate per-session agent runtime (wall-clock ms) in the backend (SQL scan
 *  of message timestamps), so the UI does not need every session's messages
 *  resident in memory. Used to backfill `runtimeMs` for sessions persisted
 *  before runtime tracking existed. */
export async function aggregateSessionRuntimeInDb(
  workspacePath: string
): Promise<Record<string, number>> {
  const result = await invoke<SessionRuntimeResult>('aggregate_session_runtime', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.runtimeJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>).filter(
      (entry): entry is [string, number] =>
        typeof entry[0] === 'string' &&
        typeof entry[1] === 'number' &&
        Number.isFinite(entry[1]) &&
        entry[1] > 0
    )
  );
}

export async function saveProjectMeta(
  workspacePath: string, key: string, value: unknown, expectedRestoreRevision?: string,
): Promise<void> {
  await invoke('save_project_meta', {
    ...(expectedRestoreRevision === undefined ? {} : { expectedRestoreRevision }),
    workspacePath: workspacePath.trim(),
    key,
    value: JSON.stringify(value),
  });
}

export async function retryProjectMeta(
  workspacePath: string, key: string, value: string, expected: string | null,
): Promise<void> {
  // Old hosts require a top-level value. They must reject this request
  // rather than silently ignore the precondition and write unconditionally.
  const retry = key === 'pending_restore_undos' ? { value, expectedRevision: expected } : { value, expected };
  await invoke('save_project_meta', { workspacePath: workspacePath.trim(), key, retry });
}

export async function loadProjectMeta(workspacePath: string, key: string): Promise<unknown | null> {
  const result = await invoke<string | null>('load_project_meta', {
    workspacePath: workspacePath.trim(),
    key,
  });
  if (!result) return null;
  try {
    return JSON.parse(result);
  } catch {
    return null;
  }
}

interface ProjectMetaResult {
  metaJson: string;
  restoreWorkspacePath?: string;
}

export async function loadAllProjectMeta(
  workspacePath: string, readRestoreValue?: (raw: string, legacyRoot?: string) => void,
): Promise<Record<string, unknown>> {
  const result = await invoke<ProjectMetaResult>('load_all_project_meta', {
    workspacePath: workspacePath.trim(),
  });
  const parsed: unknown = JSON.parse(result.metaJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid project metadata');
  const raw = (parsed as Record<string, unknown>).pending_restore_undos;
  if (typeof raw === 'string') readRestoreValue?.(raw,
    typeof result.restoreWorkspacePath === 'string' ? result.restoreWorkspacePath : undefined);
  return Object.fromEntries(
    Object.entries(parsed as Record<string, string>).map(([k, v]) => {
      try {
        return [k, JSON.parse(v)];
      } catch {
        return [k, v];
      }
    })
  );
}

// ── Context Surface / Compaction（ADR-001~007，PR1）────────────────────

export interface PersistedSurfaceNode {
  position: number;
  messageId: string;
  nodeKind: 'checkpoint' | 'conversation' | 'injected';
}

export interface PersistedContextSurface {
  sessionId: string;
  generation: number;
  parentGeneration: number | null;
  compactionId: string | null;
  renderParamsJson: string;
  createdAt: number;
  nodes: PersistedSurfaceNode[];
}

export async function loadContextSurface(
  workspacePath: string,
  sessionId: string,
  generation?: number
): Promise<PersistedContextSurface | null> {
  return invoke<PersistedContextSurface | null>('load_context_surface', {
    workspacePath: workspacePath.trim(),
    sessionId,
    generation: typeof generation === 'number' ? generation : null,
  });
}

export async function discardContextSurfacesFromGeneration(
  workspacePath: string,
  sessionId: string,
  fromGeneration: number
): Promise<void> {
  await invoke('discard_context_surfaces_from_generation', {
    workspacePath: workspacePath.trim(),
    sessionId,
    fromGeneration,
  });
}

export async function saveContextSurface(
  workspacePath: string,
  surface: {
    sessionId: string;
    generation: number;
    parentGeneration: number | null;
    compactionId: string | null;
    renderParamsJson: string;
    nodes: PersistedSurfaceNode[];
  },
  expectedHistoryRevision?: string
): Promise<void> {
  await invoke('save_context_surface', {
    workspacePath: workspacePath.trim(),
    sessionId: surface.sessionId,
    generation: surface.generation,
    parentGeneration: surface.parentGeneration,
    compactionId: surface.compactionId,
    renderParamsJson: surface.renderParamsJson,
    nodesJson: JSON.stringify(surface.nodes),
    expectedHistoryRevision,
  });
}

export interface PersistedCompactionRecord {
  id: string;
  sessionId: string;
  status: 'started' | 'completed' | 'failed';
  trigger: string;
  sourceGeneration: number;
  targetGeneration: number | null;
  checkpointMessageId: string | null;
  sourceStartMessageId: string | null;
  sourceEndMessageId: string | null;
  retainedTailStartMessageId: string | null;
  sourceMessageCount: number;
  retainedMessageCount: number;
  estimatedTokensBefore: number | null;
  estimatedTokensAfter: number | null;
  summaryMode: 'llm' | 'local-fallback';
  summaryModel: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: number;
  completedAt: number | null;
}

export interface CompactionCommitRequest {
  id: string;
  sessionId: string;
  expectedHistoryRevision?: string;
  trigger: string;
  sourceGeneration: number;
  targetGeneration: number;
  checkpointMessageId: string | null;
  parentCheckpointMessageId: string | null;
  sourceStartMessageId: string | null;
  sourceEndMessageId: string | null;
  retainedTailStartMessageId: string | null;
  sourceMessageCount: number;
  retainedMessageCount: number;
  estimatedTokensBefore: number | null;
  estimatedTokensAfter: number | null;
  sourceTokens: number | null;
  checkpointTokens: number | null;
  summaryMode: 'llm' | 'local-fallback';
  summaryProvider: string | null;
  summaryModel: string | null;
  /** 压缩已提交但摘要降级（local-fallback）的原因；写入 failure_code 供审计。 */
  degradedReason?: string | null;
  createdAt: number;
  nodes: PersistedSurfaceNode[];
  renderParamsJson: string;
}

export async function commitContextCompaction(
  workspacePath: string,
  request: CompactionCommitRequest
): Promise<{ compactionId: string; generation: number }> {
  return invoke<{ compactionId: string; generation: number }>('commit_context_compaction', {
    workspacePath: workspacePath.trim(),
    requestJson: JSON.stringify(request),
  });
}

export async function markContextCompactionFailed(
  workspacePath: string,
  failure: {
    id: string;
    sessionId: string;
    trigger: string;
    sourceGeneration: number;
    summaryMode: 'llm' | 'local-fallback';
    createdAt: number;
    failureCode: string;
    failureMessage: string;
  }
): Promise<void> {
  await invoke('mark_context_compaction_failed', {
    workspacePath: workspacePath.trim(),
    failureJson: JSON.stringify(failure),
  });
}

export async function loadContextCompactions(
  workspacePath: string,
  sessionId: string,
  limit = 50
): Promise<PersistedCompactionRecord[]> {
  return invoke<PersistedCompactionRecord[]>('load_context_compactions', {
    workspacePath: workspacePath.trim(),
    sessionId,
    limit,
  });
}

// ── Artifact 回读（PR2：history_read_artifact 的 TS 接口）────────────────

export interface ArtifactReadResult {
  artifactId: string;
  content: string;
  totalChars: number;
  truncated: boolean;
}

/**
 * 只读取回已外置的 artifact 内容（offset/limit 按字符）。安全边界在 Rust 侧：
 * 仅允许 `.CodePapr/tool-output/` 内的相对路径；此接口不会自动把内容注入
 * 未来上下文——调用方必须显式使用返回值。
 */
export async function readArtifact(
  workspacePath: string,
  artifactId: string,
  offsetChars?: number,
  limitChars?: number
): Promise<ArtifactReadResult> {
  return invoke<ArtifactReadResult>('read_artifact', {
    workspacePath: workspacePath.trim(),
    artifactId,
    offsetChars,
    limitChars,
  });
}
