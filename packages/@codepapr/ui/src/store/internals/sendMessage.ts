import { errorMessage } from '@codepapr/common';
import { invoke } from '@tauri-apps/api/core';
import { toast } from '../toastStore';
import {
  isLocalSlashCommand, parseLeadingAgentMentions, parseSlashInput, resolveSlashCommandLine,
  splitSlashAttachmentBlock, wrapCommandForSubagents,
} from '@codepapr/core';
import type { IAgentResponse, IToolDefinition } from '@codepapr/types';
import { createId } from '../../utils/createId';
import { persistChatImage } from '../../utils/chatImageStore';
import type { WorkMode } from '../../utils/agentPrompts';
import { getTranslation } from '../../utils/i18n';
import { createAssistantStream, type PassStats } from './assistantStream';
import { buildUserMessageTitleSource } from '../../utils/taskTitle';
import { activityMemoryForChat } from '../../utils/characterActivityMemory';
import { yieldToMainThread } from '../../utils/taskScheduling';
import {
  buildPrimaryModelRoute,
  selectTaskModelRoute,
  type TaskModelRoute,
} from '../../utils/modelRouting';
import {
  describeImagesWithFastModel,
  formatVisionOffloadBlock,
} from '../../utils/visionOffload';
import { resolveVisionInputAction, modelSupportsVision } from '../../utils/visionRouting';
import { createTurnUsage } from './turnUsage';
import { completeTurn, passEvidence, type PassEvidence } from './turnCompletion';
import { convergeSessionTodoListAtTurnEnd, openTodoCreationWindow } from '../../tools/todoListRegistry';
import { loadMcpToolDefinitions } from '../../tools/mcpTools';
import { preparePromptCommand, type PreparedCommand } from './promptCommand';
import { AgentDestroyedError, WorkerCrashError } from '../../agent/WorkerBackedAgent';
import { createTurnWatchdog } from './turnWatchdog';
import { buildSessionAgent, invalidateAgentHandle } from './sessionAgent';
import { recoverWorker } from '../../utils/crashRecovery';
import { createMidLoopCommit } from './midLoopCompaction';
import { hydrateSessionContext } from './contextSurfaceStore';
import { createCheckpointWriter } from './checkpointCommit';
import { scheduleDeliveryCuratorForTurn } from './memoryTurnPipeline';
import { createCompactionScope } from './compactionScope';
import { useCharactersStore } from '../charactersStore';
import { createSessionProjectMemoryReader, resetSessionProjectMemory } from './sessionProjectMemory';
import type { MidLoopCompactionCommit } from '../../agent/agentWorkerProtocol';
import { waitForPendingProjectStateSave } from '../../utils/projectStorage';
import { goalStatusLine, runGoalTurn } from './goalTurn';
import { beginGoalIteration, finishGoalPass, goalEvidence } from './goalMessages';
import { clearQuestionDraft } from './sessionHistory';

import { normalizeSettings, getSettingsError } from './settingsNormalizer';
import { chatCompactionSettings, chatProfileOverride } from './workerSettings';
import { maybeApplySessionTitle, touchSession } from './persistence';
import { saveCurrentProjectState } from './projectSnapshot';
import { pendingCheckpointLoad, saveMessageCheckpoint } from './workspaceCheckpoints';
import { appendErrorMessage, appendInfoMessage, updateSessionMessage } from './messageMutators';
import { formatAgentError } from './errorFormatting';
import { resetManualCompaction, runLocalCommand } from './localCommands';
import { shouldFallbackToPrimaryModel } from './fallbackPolicy';
import {
  buildAgentRuntimeSystemPrompt,
  buildAgentRuntimeUserPrompt,
  buildAgentSessionBootstrapPrompt,
  captureSessionCharacterPrompt,
} from './promptBuilders';
import { createProjectGraphSummaryReader } from './projectGraphSummary';
import { useAppRuntimeStore } from '../appRuntimeStore';
import {
  buildPublishCatalogSection,
  collectPublishCatalogTargets,
} from '../../papr/pluginPublishCatalog';
import {
  AgentRuntimeConfig,
  buildUiTaskToolContext,
  getAgentMessagesSince,
} from './agentFactory';
import { shouldUseSidecarAgentRuntime } from './providerFactory';
import { currentTodoDigest, generateSessionCheckpoint } from './compactionHistory';
import { handleWorkspaceMutation } from './backgroundDiagnostics';
import type {
  AgentActions,
  StoreGet,
  StoreSet,
  UIMessage,
} from './types';

// 发送前要等待项目命令、工作区等准备。读模板之前就占位，避免重复展开或并行启动。
let turnInFlight: { done: Promise<void>; awaitingHistory: boolean } | null = null;

function reserveTurn() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => { release = resolve; });
  const turn = { done, awaitingHistory: true };
  turnInFlight = turn;
  return {
    consumed() { turn.awaitingHistory = false; },
    finish() {
      if (turnInFlight === turn) turnInFlight = null;
      release();
    },
  };
}

/** 输入框已交出草稿，消息还没有进入会话，退出时不能确认已保存。 */
export function isTurnAwaitingHistory(): boolean {
  return turnInFlight?.awaitingHistory === true;
}

/** 队列 drain 前检查：isLoading 已复位但回合异步尾巴（前置 await/收尾落盘）
 *  可能仍在执行，此时启动新回合会撞单执行守卫。 */
export function isTurnInFlight(): boolean {
  return turnInFlight !== null;
}

/** 主回合已结束显示，但压缩和存档仍可能进行中。队列等 finally 释放单执行守卫。 */
export function waitForTurnCompletion(): Promise<void> {
  return turnInFlight?.done ?? Promise.resolve();
}

// checkpoint 插入基座校验（#15）已随 epoch 提交抽到 epochCompaction 模块；
// 此处保留 re-export 供既有单测引用。
export { isSafeCheckpointInsert } from './epochCompaction';

/** 切工作区：放下在飞守卫。旧回合的 finally 也会再清一次，幂等。 */
export function resetSendMessageWorkspaceGuards(): void {
  resetManualCompaction();
  resetSessionProjectMemory();
}

/** 注入「模式切换」合成消息：仅在历史中存在 ask 回复且当前非 ask 时调用
 *  （见两处调用点的 some 条件）。
 *  D-9：本消息不可能以 mode==='app' 注入——会话锁规则（ChatPanel.sessionLock）
 *  保证：首条用户消息是 ask → 锁 coding（App 模式被禁选）；首条是 app → 锁 app
 *  （不可能有 ask 回复）。因此旧的 app 专用文案分支是死代码，已删。
 *  若未来放宽会话锁（允许 app↔ask 混切），需要恢复 app 模式的专用提示文案。 */
function buildModeSwitchMessage(mode: WorkMode): UIMessage {
  return {
    id: createId(),
    role: 'assistant' as const,
    workMode: mode,
    content: `[Mode: ${mode.toUpperCase()}] You are now in ${mode} mode with full tool access. Previous ask-mode responses are for context only; use tools proactively for this task.`,
    synthetic: true,
    hidden: true,
    carryForwardInContext: true,
    timestamp: Date.now(),
  };
}

export { invalidateAgentHandle } from './sessionAgent';
export { shouldDeferIdleWatchdog } from './turnWatchdog';

export function createSendMessage(
  set: StoreSet,
  get: StoreGet,
  subscribe: (listener: (state: ReturnType<StoreGet>) => void) => () => void,
  { getWorkspaceRevision, getAgentConfigRevision, pendingProjectConfig }: {
    getWorkspaceRevision: () => number;
    getAgentConfigRevision: () => number;
    pendingProjectConfig: (path: string, revision: number) => Promise<void> | undefined;
  },
): AgentActions['sendMessage'] {
  // Agent 可跨回合复用。固定在 Agent 上的回调必须转发到当前回合，
  // 否则第二次压缩会拿第一回合的序号、取消状态和设置来校验。
  let activeMidLoopCommit: ((commit: MidLoopCompactionCommit) => Promise<void>) | undefined;

  return async (input, displayContent, mode = 'agent', images, attachedFiles) => {
    if (get().sessionMessagesLoading || get()._restoringConversation) return false;
    // 附件拼在 input 内，使用原始命令行提取参数。本地命令各自处理忙碌状态。
    const slashCommandLine = resolveSlashCommandLine(input, displayContent);
    const slash = parseSlashInput(slashCommandLine);
    const local = slash && isLocalSlashCommand(slash.name);
    if (!local && (get().isLoading || turnInFlight)) return false;
    const reservation = local ? undefined : reserveTurn();
    try {
      const scope = createCompactionScope(set, get, subscribe);
      const { settings, workspacePath: initialWorkspacePath, activeSessionId: initialSessionId } = get();
      const settingsRevision = getAgentConfigRevision();
      let ownerWorkspacePath = initialWorkspacePath;
      let ownerWorkspaceRevision = getWorkspaceRevision();
      const ownsWorkspace = () => ownerWorkspaceRevision === getWorkspaceRevision() &&
        get().workspacePath === ownerWorkspacePath;
      let ownerSessionId = initialSessionId;
      const ownsPendingSend = () => {
        const current = get();
        return !current.sessionMessagesLoading && !current._restoringConversation &&
          current._stopRequestedSeq === stopSeqAtStart && ownsWorkspace() && current.activeSessionId === ownerSessionId;
      };
      const normalizedSettings = normalizeSettings(settings);
      let cleanupInterruptedReply: (() => void) | undefined;
      let userMsg: UIMessage | null = null;
      // 本回合归属的会话（catch 中用于收尾，try 内的同名局部变量不在 catch 作用域）。
      let turnSessionId: string | null = null;
      const ownsConversation = () => ownsWorkspace() &&
        (!turnSessionId || get().sessions.some((s) => s.id === turnSessionId));
      // 本回合的序号（catch 中判断是否仍是当前回合，同 turnSessionId 需在 try 外声明）。
      let turnSeq = 0;
      // #26：消息是否已被消费（乐观追加进会话 = 草稿已被使用）。返回 false
      // 表示消息在追加前被拒绝（slash 模板展开失败等），调用方可恢复输入框
      // 草稿供用户修改重试。
      let messageConsumed = false;
      // 回合启动时的工作区路径（finally 中关闭浏览器页面用：切工作区后
      // 页面仍属于回合启动时的工作区）。
      let turnWorkspacePath = '';
      // N11：捕获启动时的停止请求序号。cancelMessage 在前置 await 阶段
      // （agent 创建前）无法取消任何在飞请求，只能递增该序号；本回合在
      // 每个前置 await 之后检查序号变化即终止。
      const stopSeqAtStart = get()._stopRequestedSeq;
      const checkpointWriter = createCheckpointWriter(set, get, ownsWorkspace, normalizedSettings.lang);
      // 本地命令的反馈和模板校验错误都需要一个能保留消息的会话。
      if (slash && !get().activeSessionId) {
        get().newSession();
        ownerSessionId = get().activeSessionId;
      }
      if (slash && local) {
        return runLocalCommand(slash.name.toLowerCase(), {
          set, get, settings: normalizedSettings, mode, busy: get().isLoading || isTurnInFlight(),
          ownsPendingSend, ownsWorkspace, scope, commit: checkpointWriter.commit,
        });
      }

      const settingsError = getSettingsError(normalizedSettings);
      if (settingsError) {
        appendErrorMessage(set, settingsError);
        saveCurrentProjectState(get());
        return false;
      }
      let command: PreparedCommand | undefined;
      if (slash) {
        const prepared = await preparePromptCommand(slash, {
          set, get, settings: normalizedSettings, mode, isCurrent: ownsPendingSend,
          pendingConfig: () => pendingProjectConfig(ownerWorkspacePath, ownerWorkspaceRevision),
        });
        if (typeof prepared === 'boolean') return prepared;
        if (!ownsPendingSend()) return false;
        command = prepared;
      }
      const slashAttachments = slash ? splitSlashAttachmentBlock(input, slashCommandLine) : '';
      const effectiveDisplay = command ? slashCommandLine : displayContent;
      let effectiveInput = command?.input ?? input;
      if (slashAttachments) effectiveInput += '\n\n' + slashAttachments;
      const goalCondition = command?.goal;
      const isGoalMode = !!goalCondition;
      const goalUserText = goalCondition?.goalText ?? '';
      const slashCommandModelHint = command?.modelHint;
      const slashCommandModelOverride = command?.modelOverride;

      const watchdog = createTurnWatchdog({
        set, get, lang: normalizedSettings.lang,
        isCurrent: () => ownsWorkspace() && get()._turnSeq === turnSeq,
      });
      const { cancellation: startupAbort, arm: armStoreIdle, waitForStartupRead } = watchdog;
      let unsubscribeTurn: (() => void) | undefined;

      const usage = createTurnUsage(set, get, ownsWorkspace);

      try {
        watchdog.listen();
        if (!ownsPendingSend()) return false;
        // 兜底：若当前没有打开任何项目（如用户中途关闭了工作区），自动创建并打开
        // 默认项目，保证本次对话的文件工具有可用工作目录。失败时保持空工作区，
        // 退化到原有的 requireWorkspace 报错行为。
        if (!ownerWorkspacePath.trim()) {
          const defaultPath = await get().ensureDefaultWorkspace();
          if (defaultPath && get().workspacePath === defaultPath) {
            ownerWorkspacePath = defaultPath;
            ownerWorkspaceRevision = getWorkspaceRevision();
            if (get().activeSessionId !== ownerSessionId) return false;
          } else if (!ownsPendingSend()) {
            return false;
          }
          // #28：创建默认项目失败时给出明确提示并拒绝发送——旧实现静默继续，
          // 后续文件工具只会报"没有可用的工作区"，用户无从下手。
          if (!get().workspacePath.trim()) {
            // 同 slash 路径：无活动会话时先建会话，否则错误提示只落在
            // 临时扁平镜像，切换/新建会话后无声消失。
            if (!get().activeSessionId) {
              get().newSession();
            }
            appendErrorMessage(set, getTranslation(normalizedSettings.lang).ensureDefaultWorkspaceFailed);
            return false;
          }
        }

        const { workspacePath, sessionMessages } = get();
        turnWorkspacePath = workspacePath;

        // 回合序号：异步收尾（取消/崩溃 catch）用它判断自己是否仍是当前回合，
        // 避免旧回合的收尾踩掉新回合的 isLoading（单执行模型）。
        turnSeq = get()._turnSeq + 1;
        set({ _turnSeq: turnSeq });

        // N11：前置 await 阶段（agent 创建前）的停止检查器——cancelMessage
        // 在此阶段没有在飞的 agent 请求可取消，只能递增 _stopRequestedSeq；
        // 本回合在每次前置 await 之后检查序号变化即抛 AbortError 终止。
        const ownsTurn = (state: ReturnType<StoreGet>) =>
          state._turnSeq === turnSeq && state._stopRequestedSeq === stopSeqAtStart &&
          ownsWorkspace();
        unsubscribeTurn = subscribe((state) => {
          if (!ownsTurn(state)) startupAbort.abort(new DOMException('Turn was cancelled', 'AbortError'));
        });
        const ensureNotStopped = () => {
          if (!ownsTurn(get())) {
            throw new DOMException('Turn was cancelled', 'AbortError');
          }
        };
        const yieldBeforeAgentPass = async () => {
          await yieldToMainThread(50);
          ensureNotStopped();
        };
        ensureNotStopped();

        // ── 消息加载失败守卫 ──
        // 该会话的消息此前从 DB 读取失败（内存中是空视图）。若直接在空视图上
        // 追加并保存，全量替换语义会把 DB 里该会话的历史消息全部抹掉。
        // 先尝试重载：成功则恢复视图，仍失败则拒绝发送并提示用户。
        const guardSid = ownerSessionId;
        if (guardSid && workspacePath && get()._messageLoadFailedSessions?.[guardSid]) {
          const loaded = await get().retryLoadSessionMessages();
          if (!ownsPendingSend()) return false;
          ensureNotStopped();
          if (!loaded) {
            appendInfoMessage(
              set,
              getTranslation(normalizedSettings.lang).sessionHistoryLoadFailed
            );
            return false;
          }
        }

        // ── 图片落盘：消息持久化的只是路径引用，发送时先把图片写入
        //    .CodePapr/chat-images/，重启/切换会话后可凭路径回填。
        //    单张写盘失败不阻断发送（该图片仅本会话可见，不持久化）。
        let persistedImages = images;
        if (persistedImages?.length && workspacePath) {
          ensureNotStopped();
          persistedImages = await Promise.all(
            persistedImages.map((image) => persistChatImage(workspacePath, image))
          );
          if (!ownsPendingSend()) return false;
          ensureNotStopped();
        }

        // The selected session must still own the input when it enters the archive.
        if (!ownsPendingSend()) return false;
        if (!ownerSessionId) {
          get().newSession();
          ownerSessionId = get().activeSessionId;
        }
        if (!ownerSessionId) return false;
        // 始终使用接收用户输入的会话。等待记忆和 MCP 时用户可能已切换会话。
        const activeSessionId = ownerSessionId;
        turnSessionId = activeSessionId;
        let characterPrompt = captureSessionCharacterPrompt(
          normalizedSettings, get().sessions, activeSessionId, mode,
        );
        if (characterPrompt?.unresolved && !useCharactersStore.getState().loaded) {
          await waitForStartupRead(useCharactersStore.getState().loadCharacters());
          if (!ownsPendingSend() || !useCharactersStore.getState().loaded) return false;
          ensureNotStopped();
          characterPrompt = captureSessionCharacterPrompt(normalizedSettings, get().sessions, activeSessionId, mode);
        }
        const boundCharacterId = get().sessions.find((session) => session.id === activeSessionId)?.activeCharacterId;
        if (characterPrompt?.prompt && boundCharacterId) {
          const { readCharacterActivityMemories } = await import('../characterActivityStore');
          const memories = await readCharacterActivityMemories(boundCharacterId).catch(() => []);
          if (!ownsPendingSend()) return false;
          ensureNotStopped();
          const currentBinding = get().sessions.find((session) => session.id === activeSessionId)?.activeCharacterId;
          if (currentBinding === boundCharacterId) {
            const memory = activityMemoryForChat(memories, effectiveDisplay ?? effectiveInput);
            if (memory) characterPrompt = { ...characterPrompt, prompt: `${characterPrompt.prompt}\n\n${memory}` };
          } else {
            characterPrompt = captureSessionCharacterPrompt(normalizedSettings, get().sessions, activeSessionId, mode);
          }
        }
        const roleplay = characterPrompt?.roleplay === true;
        const userMessageId = createId();
        userMsg = {
          id: userMessageId,
          role: 'user',
          workMode: mode,
          projectMemoryScope: roleplay ? 'roleplay' : 'project',
          content: effectiveDisplay ?? effectiveInput,
          // Save attachment text with the first draft-consuming write. Startup reads can time out
          // before we have the final wrapped prompt, and attachedFiles only stores names and sizes.
          promptContent: attachedFiles?.length && effectiveDisplay != null && effectiveDisplay !== effectiveInput
            ? effectiveInput : undefined,
          timestamp: Date.now(),
          images: persistedImages && persistedImages.length ? persistedImages : undefined,
          attachedFiles: attachedFiles && attachedFiles.length ? attachedFiles : undefined,
        };
        // 首条消息可能只有图片/附件（无文字），用兜底标题源，避免会话
        // 停留在「＋ 新任务」占位名。
        const titleSource = buildUserMessageTitleSource(
          effectiveDisplay ?? effectiveInput,
          userMsg.attachedFiles,
          userMsg.images?.length ?? 0,
          normalizedSettings.lang
        );
        set((s) => {
          const currentMsgs = s.sessionMessages[activeSessionId] ?? s.messages;
          const next = [...currentMsgs, userMsg!];
          const updatedSessions = touchSession(
            maybeApplySessionTitle(
              s.sessions, activeSessionId, titleSource,
              currentMsgs,
              normalizedSettings.lang
            ),
            activeSessionId,
            userMsg!.timestamp
          );
          return {
            sessions: updatedSessions,
            messages: next,
            _sessionInputState: clearQuestionDraft(s, activeSessionId),
            sessionMessages: { ...s.sessionMessages, [activeSessionId]: next },
            isLoading: true,
            loadingSessionId: activeSessionId,
          };
        });
        // 点不可逆：消息已进入会话，草稿视为已消费。
        messageConsumed = true;
        reservation?.consumed();
        saveCurrentProjectState(get(), { turnStartSessionId: activeSessionId });
        armStoreIdle();

        // 先显示用户原文并允许停止，待当前项目配置就绪再解析 @agent 和构建提示。
        const pending = pendingProjectConfig(workspacePath, ownerWorkspaceRevision);
        if (pending) {
          await waitForStartupRead(pending);
          ensureNotStopped();
        }
        const { _projectRulesSection: rulesSection, _skillDefinitions: skillDefinitions,
          _agentDefinitions: agentDefinitions } = get();
        // A slash command delegates through its own agent field only.
        if (!command) {
          const mentionable = agentDefinitions.filter(agent =>
            !agent.internal && (agent.name !== 'mentor' || normalizedSettings.mentorEnabled));
          const mentions = parseLeadingAgentMentions(effectiveInput, mentionable.map(agent => agent.name));
          if (mentions) {
            effectiveInput = wrapCommandForSubagents(
              mentions.body, mentions.agentNames, normalizedSettings.lang ?? 'zh-CN',
            );
          }
        }
        const memorySection = workspacePath && !roleplay && normalizedSettings.agentToolProfile !== 'minimal'
          ? await waitForStartupRead(createSessionProjectMemoryReader(workspacePath, activeSessionId)())
          : undefined;
        ensureNotStopped();
        let mcpToolDefinitions: IToolDefinition[] = [];
        let mcpToolMappings: Array<{ serverId: string; toolName: string; displayName: string }> = [];
        if (normalizedSettings.agentToolProfile !== 'minimal' && normalizedSettings.mcp.enabled && normalizedSettings.mcp.exposeTools) {
          const failed = normalizedSettings.lang === 'en' ? 'MCP tool discovery failed'
            : normalizedSettings.lang === 'zh-TW' ? 'MCP 工具探索失敗' : 'MCP 工具发现失败';
          try {
            const loadedMcpTools = await waitForStartupRead(loadMcpToolDefinitions(normalizedSettings.mcp));
            ensureNotStopped();
            mcpToolDefinitions = loadedMcpTools.definitions;
            mcpToolMappings = loadedMcpTools.toolMappings;
            if (loadedMcpTools.errors.length > 0) {
              // 连接错误原文可能包含 URL、命令参数和认证数据。只显示本地已知的服务 ID。
              const unavailable = new Set(loadedMcpTools.errors.map(error => error.serverId));
              const names = normalizedSettings.mcp.servers.filter(server => unavailable.has(server.id)).map(server => server.id);
              toast.warning([failed, ...names].join(' · '), { durationMs: 8000 });
            }
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') throw err;
            toast.warning(failed, { durationMs: 8000 });
          }
        }

        const commitMidLoop = createMidLoopCommit({
          set, get, settings: normalizedSettings, workspace: workspacePath, sessionId: activeSessionId,
          roleplay, ownsTurn, scope, writer: checkpointWriter,
        });
        let activePass: PassStats | undefined;
        activeMidLoopCommit = commit => {
          // The summary request was already billed, even if persistence fails.
          if (activePass && commit.subagentCacheStatsByTier) {
            activePass.measuredSubagents = commit.subagentCacheStatsByTier;
          }
          return watchdog.duringCommit(() => commitMidLoop(commit));
        };

        const runtimeAgentConfig: AgentRuntimeConfig = {
          // The fast vision request has its own usage, even if the later chat fails.
          onVisionUsage: measured => usage.auxiliary(activeSessionId, 'fast', measured),
          mcpToolDefinitions,
          mcpToolMappings,
          rulesSection,
          memorySection,
          characterPrompt,
          readProjectGraphSummary: createProjectGraphSummaryReader(
            workspacePath, normalizedSettings.lang ?? 'zh-CN', normalizedSettings.toolIpcTimeoutMs,
          ),
          customPrompt: normalizedSettings.systemPrompt,
          lang: normalizedSettings.lang,
          mode,
          skillDefinitions,
          agentDefinitions,
          onWorkspaceMutated: (paths) => {
            if (!ownsWorkspace()) return;
            // Skip background follow-up while the active agent run is mutating files.
            // Let the model decide whether to continue or validate next.
            handleWorkspaceMutation({
              get,
              set,
              paths,
              scheduleDiagnostics: false,
              autoRepair: false,
            });
          },
          onStreamSnapshot: () => {
            if (!ownsWorkspace() || get().loadingSessionId !== activeSessionId) return;
            // Debounced by WorkerBackedAgent (every ~2s during streaming).
            // Persists in-flight content so crash recovery can offer "retry".
            saveCurrentProjectState(get());
          },
          onMidLoopCompactionCommit: async (commit) => {
            if (!ownsWorkspace() || get().loadingSessionId !== activeSessionId || !activeMidLoopCommit) {
              throw new DOMException('Conversation changed during compaction', 'AbortError');
            }
            await activeMidLoopCommit(commit);
          },
        };
        const taskText = effectiveDisplay ?? effectiveInput;
        let route = selectTaskModelRoute(normalizedSettings, mode, taskText, slashCommandModelHint);
        const selectedProfile = chatProfileOverride(normalizedSettings, route.tier);
        if (selectedProfile) {
          route = {
            ...route,
            maxTokens: selectedProfile.maxTokens,
            temperature: selectedProfile.temperature ?? route.temperature,
            thinkingEnabled: selectedProfile.thinkingEnabled ?? route.thinkingEnabled,
          };
        }
        const compactionSettings = () => chatCompactionSettings(
          normalizedSettings, chatProfileOverride(normalizedSettings, route.tier)?.maxContextTokens,
        );
        if (slashCommandModelOverride) {
          route = { ...route, model: slashCommandModelOverride };
        }
        runtimeAgentConfig.chatTier = route.tier;
        // v5：每回合直读 MEMORY.md 重算 Bootstrap（无冻结缓存）。文件没变
        // → promptKey 相同 → 复用 agent；文件变了 → promptKey 变化 → 下回合
        // 重建（一次性前缀 miss，换取「保存即下回合生效」）。
        // Enabled-plugin inbox catalog is included (like skills): toggling a
        // publish target must refresh the session prefix on the next send.
        const publishTargets = collectPublishCatalogTargets(useAppRuntimeStore.getState());
        const pluginsSection = buildPublishCatalogSection(
          publishTargets,
          normalizedSettings.lang ?? 'zh-CN',
        );
        const runtimeSessionBootstrapPrompt = buildAgentSessionBootstrapPrompt(
          normalizedSettings,
          workspacePath,
          skillDefinitions,
          memorySection,
          pluginsSection,
          mode,
          characterPrompt,
        );
        // Inject the per-turn (memory-containing) bootstrap so the main agent's
        // log[0] actually carries the current MEMORY.md. The factory prefers
        // runtime.sessionBootstrapPrompt over its skills+custom-only fallback
        // (agentFactory.ts); without this the computed bootstrap above is used
        // only as a cache key and memory never reaches the primary agent.
        runtimeAgentConfig.sessionBootstrapPrompt = runtimeSessionBootstrapPrompt;
        const buildRoutePrompt = (active: TaskModelRoute) => {
          const runtimeSystemPrompt = buildAgentRuntimeSystemPrompt(
            normalizedSettings, mode, workspacePath, rulesSection,
            { agentDefinitions, model: active.model, tier: active.tier },
          );
          const runtimePromptKey = [runtimeSystemPrompt, runtimeSessionBootstrapPrompt]
            .filter(Boolean)
            .join('\n\n--- session-bootstrap ---\n\n');
          return { runtimeSystemPrompt, runtimePromptKey };
        };
        let { runtimeSystemPrompt, runtimePromptKey } = buildRoutePrompt(route);
        let visionSuffix = '';
        let pendingVisionWarning: string | undefined;
        const renderUserPrompt = (input: string) => buildAgentRuntimeUserPrompt({
          settings: normalizedSettings,
          mode,
          workspacePath,
          input,
          todoDigest: currentTodoDigest(activeSessionId),
          characterPrompt,
        }) + visionSuffix;
        // 创建是回合级事件：这条用户消息开启一次 `todo` 工具的 tasks 创建
        // 窗口（首次成功创建即消耗）。追加消息同样各有一次窗口；是否使用
        // 由模型判断——旧清单未跑完时应当用 updates 续用而不是重建。
        openTodoCreationWindow(activeSessionId, effectiveInput);
        let passImages = images && images.length ? images : undefined;
        if (passImages?.length) {
          const visionAction = resolveVisionInputAction(normalizedSettings, route.model, route.tier);
          const visionT = getTranslation(normalizedSettings.lang);
          if (visionAction === 'offload') {
            try {
              const description = await waitForStartupRead(describeImagesWithFastModel(normalizedSettings, passImages, {
                lang: normalizedSettings.lang,
                hint: effectiveInput,
                signal: startupAbort.signal,
                onUsage: runtimeAgentConfig.onVisionUsage,
              }));
              visionSuffix = `\n\n${formatVisionOffloadBlock(
                normalizedSettings.lang ?? 'zh-CN',
                description,
              )}`;
            } catch {
              startupAbort.signal.throwIfAborted();
              toast.warning(visionT.visionOffloadFailedWarning);
            }
            passImages = undefined;
          } else if (visionAction === 'drop') {
            // A failed fast request can still send the original file on the primary route.
            if (route.tier === 'fast' && !isGoalMode) pendingVisionWarning = visionT.visionNoModelWarning;
            else toast.warning(visionT.visionNoModelWarning);
            passImages = undefined;
          }
          ensureNotStopped();
        }
        // History maintenance runs after each queued save. Hydrate the live
        // archive so cancellation, retries and normal turns see the same rows.
        await waitForStartupRead(waitForPendingProjectStateSave(workspacePath, 'turn'));
        ensureNotStopped();
        const liveMessages = get().sessionMessages[activeSessionId] ?? sessionMessages[activeSessionId] ?? [];
        const initialHistory = await waitForStartupRead(hydrateSessionContext(
          workspacePath, activeSessionId, liveMessages,
        ));
        ensureNotStopped();
        const withModeSwitch = (history: UIMessage[]) =>
          mode !== 'ask' && history.some((m) => m.role === 'assistant' && m.workMode === 'ask')
            ? [...history, buildModeSwitchMessage(mode)]
            : history;
        // chat() appends the current input itself, including after a crash.
        let retryBaseMessages = withModeSwitch(
          (initialHistory.messages as UIMessage[]).filter(message => message.id !== userMessageId),
        );
        let { _agent: agent } = get();
        const { _agentSessionId: agentSessionId, _agentModel: agentModel, _agentPromptKey: agentPromptKey } = get();
        // 调用模型前的准备、重试期间也可能保存了设置。保留当前回合可取消的
        // 句柄，但不能把用旧配置创建的实例重新标为下一轮可复用。
        const rememberAgent = () => {
          const state = get();
          const reusable = settingsRevision === getAgentConfigRevision()
            && state._skillDefinitions === skillDefinitions && state._agentDefinitions === agentDefinitions;
          set({
            _agent: agent, _agentSessionId: activeSessionId,
            _agentModel: reusable ? route.model : null,
            _agentPromptKey: reusable ? runtimePromptKey : null,
          });
        };
        const buildTurnAgent = (sid: string, history: UIMessage[], useMainThread = false) =>
          buildSessionAgent(get, {
            settings: normalizedSettings, sessionId: sid, workspacePath, messages: history,
            route, runtimeSystemPrompt, runtimeAgentConfig,
          }, useMainThread);
        const primaryRoute = buildPrimaryModelRoute(normalizedSettings, 'fast-fallback');

        if (!agent || agent.isCrashed() || (agentSessionId !== null && agentSessionId !== activeSessionId)
          || agentModel !== route.model || (agent.chatTier ?? 'primary') !== route.tier
          || (agentPromptKey !== null && agentPromptKey !== runtimePromptKey)) {
          if (agent) invalidateAgentHandle(get, set);
          agent = buildTurnAgent(activeSessionId, retryBaseMessages);
          rememberAgent();
        }

        let passStart: number | null = null;

        // Do not mutate a prompt that a queued save may still be reading.
        const recordUserPrompt = (prompt: string) => {
          updateSessionMessage(set, activeSessionId, userMessageId, row => {
            const promptContent = row.content === prompt ? undefined : prompt;
            return row.promptContent === promptContent ? row : { ...row, promptContent };
          });
        };
        const runtimeUserPrompt = isGoalMode ? effectiveInput : renderUserPrompt(effectiveInput);
        if (!isGoalMode) recordUserPrompt(runtimeUserPrompt);

        // git checkpoint (anchored to the already-displayed user message)
        const preparing = pendingCheckpointLoad(get());
        if (preparing) {
          await waitForStartupRead(preparing);
          ensureNotStopped();
        }
        if (get()._gitReady) {
          await saveMessageCheckpoint({
            get, set, sessionId: activeSessionId, userMessageId: userMsg.id,
            userMessageText: effectiveDisplay ?? effectiveInput, isCurrent: () => ownsTurn(get()),
          });
          ensureNotStopped();
        }
        const reply = createAssistantStream({
          set, get, sessionId: activeSessionId, workspacePath: turnWorkspacePath,
          mode, lang: normalizedSettings.lang, activity: armStoreIdle,
          isCurrent: () => ownsTurn(get()) && get().loadingSessionId === activeSessionId,
        });
        cleanupInterruptedReply = reply.cleanup;
        reply.start(route);
        armStoreIdle();
        await yieldBeforeAgentPass();

        let passStartedTools = false;
        const runAgentPass = async (
          passInput: string,
          passImages?: import('@codepapr/types').IImageContent[],
          passUserMessageId?: string,
        ) => {
          ensureNotStopped();
          passStartedTools = false;
          armStoreIdle();
          const pass = reply.openPass(route);
          activePass = pass.stats;
          let response: IAgentResponse | undefined;
          try {
            const chat = agent!.chat(passInput, pass.onStream, passImages, passUserMessageId ?? userMessageId);
            response = await watchdog.waitForChat(agent!, chat);
            ensureNotStopped();
          } catch (error) {
            usage.failed(activeSessionId, route.tier, pass.stats, response);
            throw error;
          } finally {
            activePass = undefined;
            passStartedTools = pass.stats.startedTools;
            pass.close();
          }

          usage.record(pass.stats, response, isGoalMode ? { sessionId: activeSessionId, tier: route.tier } : undefined);
          return response;
        };

        // 本回合是否已降级到主线程 Agent（回合结束后清空 _agent，下条消息重建 Worker）。
        let temporaryAgent: typeof agent | null = null;

        const runWithCrashRecovery = (
          passInput: string,
          passImages?: import('@codepapr/types').IImageContent[],
          passUserMessageId?: string,
        ) => recoverWorker({
          signal: startupAbort.signal,
          lang: normalizedSettings.lang ?? 'zh-CN',
          usesSidecar: shouldUseSidecarAgentRuntime,
          startedTools: () => passStartedTools,
          run: () => {
            passStart = typeof agent?.getSession === 'function' ? agent.getSession().logStore.length() : null;
            return runAgentPass(passInput, passImages, passUserMessageId);
          },
          prepareHistory: async () => {
            // A later Goal pass may have compacted the log. Rebuild just the
            // completed prefix, excluding this pass and its partial reply.
            if (!passUserMessageId || passUserMessageId === userMessageId) return;
            const archive = get().sessionMessages[activeSessionId] ?? [];
            const anchor = archive.findIndex((message) => message.id === passUserMessageId);
            if (anchor < 0) throw new DOMException('Goal iteration was removed', 'AbortError');
            const priorIds = new Set(archive.slice(0, anchor).map((message) => message.id));
            const hydrated = await waitForStartupRead(hydrateSessionContext(workspacePath, activeSessionId, archive));
            ensureNotStopped();
            retryBaseMessages = withModeSwitch(
              (hydrated.messages as UIMessage[]).filter((message) => priorIds.has(message.id)),
            );
          },
          rebuild: async (useMainThread) => {
            ensureNotStopped();
            if (get()._agent === agent) invalidateAgentHandle(get, set);
            agent = buildTurnAgent(activeSessionId, retryBaseMessages, useMainThread);
            rememberAgent();
            temporaryAgent = useMainThread ? agent : null;
            reply.retry(route);
            await yieldBeforeAgentPass();
          },
        });

        // Goal 迭代间和回合结束后使用同一套生成、提交与重建逻辑。
        const compactAfterPass = async (goalSignal?: AbortSignal) => {
          const sid = activeSessionId;
          const owner = (state: ReturnType<StoreGet>) => ownsTurn(state) &&
            (goalSignal ? !goalSignal.aborted : !state.isLoading && state.loadingSessionId === null);
          if (!owner(get())) return;
          const baseMessages = get().sessionMessages[sid] ?? [];
          const checkpoint = await generateSessionCheckpoint(
            compactionSettings(), baseMessages, workspacePath, sid, () => owner(get()),
            goalSignal ? true : undefined, goalSignal ?? startupAbort.signal,
          );
          if (!checkpoint || !owner(get())) return;
          const result = await scope.apply({
            checkpoint, baseMessages, trigger: goalSignal ? 'manual' : 'token-limit',
            sessionId: sid, workspacePath, settings: normalizedSettings, commit: checkpointWriter.commit,
            rebuild: {
              skillDefinitions, pluginsSection, mode, route, runtimeSystemPrompt, runtimeAgentConfig,
              fallbackBootstrapPrompt: runtimeSessionBootstrapPrompt,
            },
          }, owner, goalSignal);
          if (result.rebuiltAgent) agent = result.rebuiltAgent;
          if (!goalSignal && result.committed && owner(get())) saveCurrentProjectState(get());
        };

        let resp: IAgentResponse;
        const evidence: PassEvidence[] = [];
        if (isGoalMode && goalCondition) {
          const sid = activeSessionId;
          const verifier = buildUiTaskToolContext(normalizedSettings, workspacePath, runtimeAgentConfig, {
            model: route.model, thinkingEnabled: route.thinkingEnabled, temperature: route.temperature,
            maxTokens: route.maxTokens, systemPrompt: runtimeSystemPrompt,
          }, sid);
          const goalResult = await runGoalTurn({
            condition: goalCondition, userGoalText: goalUserText, settings: normalizedSettings,
            workspacePath, verifier, turnSignal: startupAbort.signal,
            onVerifierUsage: (tier, stats) => usage.auxiliary(sid, tier, stats),
            runWorkerTurn: async (turnPrompt, feedback) => {
              ensureNotStopped();
              let turnUserId = userMessageId;
              if (feedback) {
                turnUserId = beginGoalIteration(set, sid, mode, turnPrompt);
                reply.start(route);
                await yieldBeforeAgentPass();
              } else {
                const input = slashAttachments ? `${turnPrompt}\n\n${slashAttachments}` : turnPrompt;
                turnPrompt = renderUserPrompt(input);
                recordUserPrompt(turnPrompt);
              }
              try {
                const response = await runWithCrashRecovery(turnPrompt, feedback ? undefined : passImages, turnUserId);
                const messages = getAgentMessagesSince(agent, passStart);
                evidence.push(passEvidence(messages, mode, normalizedSettings.lang));
                finishGoalPass(set, sid, reply.id, response);
                return goalEvidence(response, messages);
              } catch (error) {
                // GoalRunner turns worker exceptions into terminal states,
                // so this failure never reaches the normal chat catch.
                if (agent && get()._agent === agent) invalidateAgentHandle(get, set);
                if (error instanceof AgentDestroyedError) throw new DOMException('Goal cancelled', 'AbortError');
                throw error;
              }
            },
            compact: compactAfterPass,
          });
          if (!ownsConversation()) return messageConsumed;
          if (goalResult.status !== 'satisfied' && ownsTurn(get())) get().setQueuePaused(sid, true);
          resp = {
            role: 'assistant',
            content: goalStatusLine(goalResult, normalizedSettings.lang),
            question: goalResult.question,
          };
        } else {
          try {
            resp = await runWithCrashRecovery(runtimeUserPrompt, passImages);
          } catch (error) {
            ensureNotStopped();
            if (error instanceof DOMException && error.name === 'AbortError') {
              throw error;
            }
            if (passStartedTools || !shouldFallbackToPrimaryModel(error, route, normalizedSettings)) {
              throw error;
            }

            // fast 模型提供方错误降级主模型（与崩溃恢复正交：崩溃已在
            // runWithCrashRecovery 内重建/降级处理，不会走到这里）。
            route = primaryRoute;
            runtimeAgentConfig.chatTier = route.tier;
            ({ runtimeSystemPrompt, runtimePromptKey } = buildRoutePrompt(route));
            if (get()._agent === agent) invalidateAgentHandle(get, set);
            if (images?.length) {
              // Route the original attachment for this request. The failed fast
              // profile may have already omitted images it cannot process.
              const acceptsImages = modelSupportsVision(normalizedSettings, route.model, route.tier);
              if (passImages?.length && !acceptsImages) {
                toast.warning(getTranslation(normalizedSettings.lang).visionOffloadFailedWarning);
              }
              passImages = acceptsImages ? images : undefined;
            }
            agent = buildTurnAgent(activeSessionId, retryBaseMessages);
            rememberAgent();

            reply.retry(route);
            await yieldBeforeAgentPass();
            resp = await runWithCrashRecovery(runtimeUserPrompt, passImages);
          }
          if (pendingVisionWarning && !passImages?.length) toast.warning(pendingVisionWarning);
          evidence.push(passEvidence(getAgentMessagesSince(agent, passStart), mode, normalizedSettings.lang));
        }
        completeTurn(set, {
          sessionId: activeSessionId, assistantId: reply.id, mode, route, step: reply.step,
          startedAt: userMsg?.timestamp, response: resp, evidence,
          withUsage: stats => usage.complete(stats, route.tier),
        });
        // UI 已经显示完整回复，先保存它，再等待可能耗时数分钟的压缩。
        // 切换工作区或关闭应用时，退出流程只会补存仍在流式输出的回合。
        convergeSessionTodoListAtTurnEnd(activeSessionId);
        saveCurrentProjectState(get());
        // 临时实例只服务当前回合，Goal 中途压缩可能已将它换成正常 Worker。
        if (temporaryAgent && get()._agent === temporaryAgent) invalidateAgentHandle(get, set);
        // v5 卡点 1（交付）：双信号门 curator，fire-and-forget。只切「本回合」
        // 消息——历史里的旧「必须…」线索不该每回合重复触发。门未命中但文件
        // 达预算压力线时，同卡点内兜底跑 consolidate 纯整理（ADR-017）。
        if (!roleplay && get().workspacePath === workspacePath) {
          const turnHistory = get().sessionMessages[activeSessionId] ?? [];
          const turnAnchorIndex = turnHistory.findIndex((message) => message.id === userMessageId);
          if (turnAnchorIndex >= 0) {
            scheduleDeliveryCuratorForTurn({
              workspacePath,
              sessionId: activeSessionId,
              turnMessages: turnHistory.slice(turnAnchorIndex),
              settings: normalizedSettings,
              workMode: mode,
            });
          }
        }
        // The response is already complete and accounted for. A background
        // summary failure must not pause the queue or charge the turn again.
        try {
          await compactAfterPass();
        } catch (error) {
          if (ownsTurn(get())) {
            const notice = getTranslation(normalizedSettings.lang).compactBackgroundFailed;
            toast.warning(notice.replace('{{error}}', () => errorMessage(error)), { durationMs: 8000 });
          }
        }
      } catch (err) {
        if (!ownsConversation()) return messageConsumed;
        // 以本回合捕获的会话为准收尾（用户可能已切换到别的会话）。
        const sid = turnSessionId ?? get().activeSessionId;
        // Only the owner can release the loading state and retire its runtime.
        // A late failure must leave the new turn's agent and queue untouched.
        const stillCurrentTurn = get()._turnSeq === turnSeq;
        if (stillCurrentTurn) {
          if (sid) get().setQueuePaused(sid, true);
          set({ isLoading: false, loadingSessionId: null });
          invalidateAgentHandle(get, set);
        }
        cleanupInterruptedReply?.();
        const cancelled = err instanceof AgentDestroyedError ||
          (err instanceof DOMException && err.name === 'AbortError');
        if (!cancelled) {
          const crashPrefix = err instanceof WorkerCrashError
            ? (normalizedSettings.lang === 'en'
              ? 'Agent worker crashed. '
              : normalizedSettings.lang === 'zh-TW'
                ? 'Agent Worker 崩潰。'
                : 'Agent Worker 崩溃。')
            : '';
          appendErrorMessage(set, crashPrefix + formatAgentError(err, normalizedSettings.lang ?? 'zh-CN'), sid);
        }
        usage.interrupt(sid, userMsg?.timestamp);
        if (sid && stillCurrentTurn) {
          convergeSessionTodoListAtTurnEnd(sid);
        }
        saveCurrentProjectState(get());
      } finally {
        unsubscribeTurn?.();
        activeMidLoopCommit = undefined;
        watchdog.dispose();
        void (async () => {
          try {
            // #25：旧回合的 finally 可能晚于新回合启动才执行（取消 ACK 晚到后
            // 立刻重发）。此时 close_browser_page 会关掉新回合刚打开的同
            // 工作区浏览器页。仅当本回合仍是当前回合时才关闭；否则交给
            // 新回合自己的 finally 清理（每回合 finally 都会执行关闭）。
            if (!messageConsumed || get()._turnSeq !== turnSeq) {
              return;
            }
            // 用回合开始时的捕获路径而非实时路径：回合中途切换工作区时，
            // 浏览器页面属于回合启动时的工作区，按实时路径关闭会 miss，
            // 导致旧工作区的浏览器会话泄漏（close_browser_page 按键查找）。
            await invoke('close_browser_page', { workspacePath: turnWorkspacePath });
          } catch {
            // no-op: browser may not have been opened this turn
          }
        })();
      }
      return messageConsumed;
    } finally {
      reservation?.finish();
    }
  };
}
