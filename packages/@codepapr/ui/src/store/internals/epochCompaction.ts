/**
 * epochCompaction（v5）：压缩 epoch 的统一提交（所有主线程入口共用）。
 *
 * 顺序（ADR-005 / ADR-015/016）：
 *   1. curator 落 MEMORY.md（pre-compact 卡点，写入发生在 Bootstrap 重渲染前）；
 *   2. rebuild 策略重读记忆，准备新 Bootstrap；
 *   3. 基座校验后插 checkpoint；
 *   4. /compact 清空旧句柄；await 单事务 commit（失败在 commitCheckpointOrdered 内回滚）；
 *   5. rebuild 仅在提交成功后替换运行中的 Bootstrap 和 agent。
 *
 * 回合末、Goal 迭代间隙、/compact 全部走这一条路。Bootstrap 刷新失败非致命：
 * 沿用回合首冻结的 Bootstrap，绝不产出无记忆前缀的新 epoch。
 */

import type { CompactionTrigger, ICacheStatistics } from '@codepapr/types';
import type { SkillDefinition } from '@codepapr/core';
import type { AgentRuntimeHandle } from '../../agent/WorkerBackedAgent';
import { insertCheckpointAtRetainedBoundary } from '../../utils/contextCompaction';
import { checkpointHistory, type CheckpointBoundary } from './compactionHistory';
import type { ContextCheckpointPayload } from '../../utils/contextCompaction';
import type { WorkMode } from '../../utils/agentPrompts';
import type { TaskModelRoute } from '../../utils/modelRouting';
import type { AgentRuntimeConfig } from './agentFactory';
import { buildSessionAgent, EMPTY_AGENT, retireAgent } from './sessionAgent';
import { runPreCompactCurator } from './memoryTurnPipeline';
import { buildAgentSessionBootstrapPrompt } from './promptBuilders';
import { createSessionProjectMemoryReader } from './sessionProjectMemory';
import { addConversationStats, getSessionConversationStats } from './stats';
import type { Settings, StoreGet, StoreSet, UIMessage } from './types';

/**
 * checkpoint 计划基于 base 消息数组计算（压缩模型调用期间 isLoading=false，
 * 用户可能 reset/清空/追加消息）。应用前校验当前数组是否仍是安全的插入基座：
 * 允许追加（长度增长且 insertIndex 之前的内容一致）；禁止删除/重排——旧
 * insertIndex 落到末尾会让已删除内容以摘要形式复活（#15）。
 */
export function isSafeCheckpointInsert(
  base: readonly UIMessage[] | undefined,
  current: readonly UIMessage[] | undefined,
  insertIndex: number
): boolean {
  if (base === current) return true;
  if (!base || !current) return false;
  if (current.length < base.length) return false;
  const checkLen = Math.min(Math.max(insertIndex, 0), base.length);
  for (let i = 0; i < checkLen; i += 1) {
    if (current[i] !== base[i]) return false;
  }
  return true;
}

/** maybeGenerateContextCheckpoint 成功分支的最小形状（避免模块间类型环）。 */
export interface EpochCheckpoint extends CheckpointBoundary {
  message: UIMessage;
  cacheStats?: ICacheStatistics;
  modelTier: 'primary' | 'fast' | 'local';
}

export interface EpochCommitRequest {
  sessionId: string;
  workspace: string;
  messages: UIMessage[];
  trigger: CompactionTrigger;
  payload: ContextCheckpointPayload | null;
  checkpointMessageId: string;
}

/** 单事务提交回调（sendMessage 的 commitCheckpointOrdered；含失败回滚与 toast）。 */
export type EpochCommit = (request: EpochCommitRequest) => Promise<boolean>;

interface EpochCompactionCommon {
  checkpoint: EpochCheckpoint;
  baseMessages: readonly UIMessage[];
  trigger: CompactionTrigger;
  sessionId: string;
  /** curator 与 Bootstrap 都在这个工作区上读写记忆。 */
  workspacePath: string;
  settings: Settings;
  commit: EpochCommit;
  abortSignal?: AbortSignal;
}

/** rebuild 策略独有的运行时上下文（Goal 循环重建后要接管新句柄）。 */
export interface EpochRebuildContext {
  skillDefinitions: readonly SkillDefinition[];
  pluginsSection?: string;
  mode: WorkMode;
  route: TaskModelRoute;
  runtimeSystemPrompt: string;
  /** 回合首冻结的 Bootstrap：刷新失败时沿用，绝不产出无记忆前缀的 epoch。 */
  fallbackBootstrapPrompt?: string;
  runtimeAgentConfig: AgentRuntimeConfig;
}

export type EpochCompactionParams =
  | (EpochCompactionCommon & { strategy?: 'rebuild'; rebuild: EpochRebuildContext })
  | (EpochCompactionCommon & { strategy: 'destroy'; roleplay?: boolean });

export interface EpochCompactionResult {
  /** checkpoint 通过基座校验并已写入消息数组。 */
  applied: boolean;
  /** surface 单事务提交成功；false 时 commit 内部已回滚 checkpoint 消息。 */
  committed: boolean;
  /** rebuild 策略下就地重建的新 agent（Goal 循环据此替换在飞句柄）。 */
  rebuiltAgent: AgentRuntimeHandle | null;
}

const UNAPPLIED_EPOCH: EpochCompactionResult = { applied: false, committed: false, rebuiltAgent: null };

export async function applyEpochCompaction(
  get: StoreGet,
  set: StoreSet,
  params: EpochCompactionParams
): Promise<EpochCompactionResult> {
  const {
    checkpoint,
    baseMessages,
    trigger,
    sessionId: sid,
    workspacePath,
    settings,
    commit,
    abortSignal,
  } = params;
  const ownerStillCurrent = () => !abortSignal?.aborted && get().workspacePath === workspacePath &&
    isSafeCheckpointInsert(baseMessages, get().sessionMessages[sid] ?? [], checkpoint.insertIndex);
  if (!ownerStillCurrent()) return UNAPPLIED_EPOCH;
  const strategy = params.strategy ?? 'rebuild';
  const rebuildContext = params.strategy === 'destroy' ? null : params.rebuild;
  const roleplay = params.strategy === 'destroy' ? params.roleplay : rebuildContext?.runtimeAgentConfig.characterPrompt?.roleplay;
  const readMemory = createSessionProjectMemoryReader(workspacePath, sid, rebuildContext?.runtimeAgentConfig.memorySection);

  // The checkpoint is still used for chat. For project memory, use the raw folded turns.
  if (workspacePath.trim() && !roleplay) {
    await runPreCompactCurator({
      workspacePath,
      sessionId: sid,
      foldedMessages: checkpoint.selection?.folded ?? baseMessages.slice(0, checkpoint.insertIndex),
      settings,
      ...(abortSignal ? { abortSignal } : {}),
    });
  }
  if (!ownerStillCurrent()) return UNAPPLIED_EPOCH;

  const prevAgent = get()._agent;
  const prevAgentOwner = get()._agentSessionId;

  let epochPromptKey: string | null = null;
  const bootstrapPatch: Pick<AgentRuntimeConfig, 'memorySection' | 'sessionBootstrapPrompt'> = {};
  if (rebuildContext) {
    const {
      runtimeSystemPrompt,
      fallbackBootstrapPrompt,
      runtimeAgentConfig,
      skillDefinitions,
      pluginsSection,
      mode,
    } = rebuildContext;
    // 压缩 = epoch 变化：Bootstrap 随 epoch 刷新。重读记忆重渲染，写回 config
    // ——就地重建与之后任何 crash/换模型重建都拿到刷新版，而不是回合首冻结的
    // 旧快照。刷新失败非致命：沿用旧 Bootstrap。
    let epochBootstrap = fallbackBootstrapPrompt;
    try {
      const epochMemorySection = settings.agentToolProfile === 'minimal' || roleplay ? undefined : await readMemory();
      if (!ownerStillCurrent()) return UNAPPLIED_EPOCH;
      epochBootstrap = buildAgentSessionBootstrapPrompt(
        settings,
        workspacePath,
        skillDefinitions,
        epochMemorySection,
        pluginsSection,
        mode,
        runtimeAgentConfig.characterPrompt ?? null,
      );
      bootstrapPatch.memorySection = epochMemorySection;
    } catch {
      // keep frozen turn-start bootstrap
    }
    if (!ownerStillCurrent()) return UNAPPLIED_EPOCH;
    if (epochBootstrap && epochBootstrap !== runtimeAgentConfig.sessionBootstrapPrompt) {
      bootstrapPatch.sessionBootstrapPrompt = epochBootstrap;
    }
    epochPromptKey = [runtimeSystemPrompt, epochBootstrap]
      .filter(Boolean)
      .join('\n\n--- session-bootstrap ---\n\n');
  }

  let turnNextMessages: UIMessage[] | null = null;
  let detached: AgentRuntimeHandle | null = null;
  set((s) => {
    if (abortSignal?.aborted || s.workspacePath !== workspacePath) return {};
    const currentSessionMessages = s.sessionMessages[sid] ?? [];
    // 校验插入基座：reset/清空后旧 insertIndex 会把已删除内容以摘要形式
    // 插回末尾（复活）——整个 checkpoint 丢弃。
    if (!isSafeCheckpointInsert(baseMessages, currentSessionMessages, checkpoint.insertIndex)) {
      return {};
    }
    const nextSessionMessages = insertCheckpointAtRetainedBoundary(
      currentSessionMessages,
      checkpoint.message,
      checkpoint.insertIndex
    );
    turnNextMessages = nextSessionMessages;
    const isCurrentSession = s.activeSessionId === sid;
    // 空摘要降级为 local 时，调用过的模型仍是本次指定的压缩档。
    const usageTier = checkpoint.modelTier === 'local' ? settings.compactionModel : checkpoint.modelTier;
    const statsPatch = checkpoint.cacheStats
      ? {
          sessionConversationStats: {
            ...s.sessionConversationStats,
            [sid]: addConversationStats(
              getSessionConversationStats(s.sessionConversationStats, sid),
              usageTier,
              checkpoint.cacheStats
            ),
          },
        }
      : {};
    // checkpoint 生成期间用户可能已切走：只更新目标会话的消息与统计。
    // s._agent 属于当前查看的会话，绝不能清空/替换（旧实现会句柄泄漏）。
    if (!isCurrentSession) {
      return {
        sessionMessages: { ...s.sessionMessages, [sid]: nextSessionMessages },
        ...statsPatch,
      };
    }
    if (strategy === 'destroy' && s._agentSessionId === sid) detached = s._agent;
    return {
      messages: nextSessionMessages,
      sessionMessages: { ...s.sessionMessages, [sid]: nextSessionMessages },
      conversationStats: checkpoint.cacheStats
        ? addConversationStats(
            s.conversationStats,
            usageTier,
            checkpoint.cacheStats
          )
        : s.conversationStats,
      ...statsPatch,
      ...(detached ? EMPTY_AGENT : {}),
    };
  });
  if (!turnNextMessages) return UNAPPLIED_EPOCH;
  if (detached) retireAgent(detached);
  // ADR-005 单事务提交。必须 await：失败回滚不得与下一回合的 surface 读取
  // 竞态（旧 void commit 的「UI 有 checkpoint、surface 未提交」窗口在这里消失）。
  const committed = await commit({
    sessionId: sid,
    workspace: workspacePath,
    messages: checkpointHistory(turnNextMessages, checkpoint, checkpoint.message.id),
    trigger,
    payload: checkpoint.message.contextCheckpoint ?? null,
    checkpointMessageId: checkpoint.message.id,
  });
  const result: EpochCompactionResult = { applied: true, committed, rebuiltAgent: null };
  if (!committed || !rebuildContext) return result;

  // 回滚时 Goal 直接复用旧 log。落库后也只替换原会话仍持有的句柄，
  // 使用带实际 generation 的消息，避免把在途快照交给下一次迭代。
  const current = get();
  if (current.workspacePath !== workspacePath || current.activeSessionId !== sid ||
      current._agent !== prevAgent || current._agentSessionId !== prevAgentOwner ||
      (prevAgent && prevAgentOwner !== sid)) return result;
  const messages = current.sessionMessages[sid];
  if (!ownerStillCurrent() || !messages?.some((message) => message.id === checkpoint.message.id)) {
    if (prevAgent) {
      set(EMPTY_AGENT);
      retireAgent(prevAgent);
    }
    return result;
  }
  const { route, runtimeSystemPrompt, runtimeAgentConfig } = rebuildContext;
  Object.assign(runtimeAgentConfig, bootstrapPatch);
  try {
    result.rebuiltAgent = buildSessionAgent(get, {
      settings, sessionId: sid, workspacePath, route, runtimeSystemPrompt, runtimeAgentConfig,
      messages: checkpointHistory(messages, checkpoint, checkpoint.message.id),
    });
  } catch (error) {
    // The old agent still carries the pre-compaction context. Rebuild from
    // persisted history on the next send even if startup fails this time.
    if (prevAgent && get()._agent === prevAgent) {
      set(EMPTY_AGENT);
      retireAgent(prevAgent);
    }
    throw error;
  }
  set({
    _agent: result.rebuiltAgent,
    _agentModel: route.model,
    _agentPromptKey: epochPromptKey,
    _agentSessionId: sid,
  });
  if (prevAgent) retireAgent(prevAgent);
  return result;
}
