import type { ICacheStatistics, IMessage } from '@codepapr/types';
import {
  normalizeToolCallRuns,
  renderTodoListDigest,
  CONTEXT_COMPACTION_VERSION_V4,
  TOOL_SUMMARY_METADATA_KEY,
  type ContextCompactionConfig,
} from '@codepapr/core';
import {
  buildEffectiveContextMessages,
  checkpointBodyFromLog,
  insertCheckpointAtRetainedBoundary,
  type ContextMessageLike,
} from '../utils/contextCompaction';
import { COMPACT_TRIGGER_RATIO } from '@codepapr/core';
import { foldedTurnCheckpoint, isModelVisibleUiMessage, SESSION_BOOTSTRAP_MESSAGE_ID } from '../utils/contextSurface';
import { maybeGenerateContextCheckpoint, type ContextCheckpointProvenanceOptions } from '../store/internals/contextCheckpoint';
import { effectiveMaxContextTokens, type ContextProvider } from '../utils/contextLimits';
import { getTodoListContext } from '../tools/todoListRegistry';
import type { CompactionSettings, UIToolInvocation } from '../store/internals/types';
import type { MidLoopCompactionCommit } from './agentWorkerProtocol';
import type { UsageByTier } from '../utils/agentUsage';

/** v4：prune 层已随骨架引擎删除（buildEffectiveContextMessages 不再裁剪；
 *  工具结果只存在于逐字 tail 内，单条巨型输出由入口护栏约束）。 */

/**
 * Convert core log messages (IMessage, with toolCalls/toolResult) into the
 * ui-layer ContextMessageLike shape (with toolInvocations) that the compaction
 * pipeline consumes. Tool results are re-attached to their assistant's
 * toolInvocations (matched by toolCallId); the standalone tool messages are then
 * skipped so the round-trip back through toCoreTailMessages is wire-faithful
 * (the tool message `content` is preserved verbatim).
 */
type CompactionMessage = ContextMessageLike & { role: 'user' | 'assistant' | 'error' };
type RecordSummaryUsage = (tier: 'primary' | 'fast', stats: ICacheStatistics) => UsageByTier;

export function coreMessagesToContextMessages(coreMessages: IMessage[]): CompactionMessage[] {
  // IDs can repeat in different turns. The same normalizer as RequestBuilder
  // pairs each call with its adjacent result, including interruptions.
  const messages = normalizeToolCallRuns(coreMessages);
  const result: CompactionMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index];
    if (msg.metadata?.contextCheckpoint === true) {
      // The wire projection emits a user turn for provider compatibility. It is
      // a prior checkpoint, never a new question or a source message to archive.
      const { generatedAt, modelName, taskLineStart } = msg.metadata;
      result.push({
        id: msg.id, role: 'assistant', timestamp: msg.timestamp, synthetic: true, hidden: true, content: '',
        contextCheckpoint: {
          version: CONTEXT_COMPACTION_VERSION_V4,
          renderedContent: msg.content,
          summary: checkpointBodyFromLog(msg.content),
          ...(typeof taskLineStart === 'number' && { taskLineStart }),
          sourceMessageCount: 0,
          sourceChars: 0,
          generatedAt: typeof generatedAt === 'number' ? generatedAt : msg.timestamp,
          modelName: typeof modelName === 'string' ? modelName : 'local-checkpoint',
          modelTier: 'local',
        },
      });
      continue;
    }
    if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
      const toolInvocations: UIToolInvocation[] = msg.toolCalls.map((tc, offset) => {
        const toolMsg = messages[index + offset + 1];
        const success = toolMsg?.toolResult?.success ?? false;
        const frozenSummary = toolMsg?.metadata?.[TOOL_SUMMARY_METADATA_KEY];
        return {
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
          status: success ? 'success' : 'error',
          output: toolMsg.content,
          contextContent: toolMsg.content,
          durationMs: toolMsg.durationMs,
          error: toolMsg?.toolResult?.error,
          ...(typeof frozenSummary === 'string' ? { contextSummary: frozenSummary } : {}),
        };
      });
      result.push({
        id: msg.id,
        role: 'assistant',
        content: msg.content,
        reasoningContent: msg.reasoningContent,
        toolInvocations,
        durationMs: msg.durationMs,
        timestamp: msg.timestamp,
      });
      continue;
    }

    // Standalone tool messages are represented via the preceding assistant's
    // toolInvocations; skip them (orphans are dropped).
    if (msg.role === 'tool') {
      continue;
    }

    result.push({
      id: msg.id,
      role: msg.role === 'user' ? 'user' : 'assistant',
      content: msg.content,
      reasoningContent: msg.reasoningContent,
      images: msg.images,
      durationMs: msg.durationMs,
      timestamp: msg.timestamp,
      ...(msg.metadata ? { metadata: msg.metadata } : {}),
      ...(msg.id === SESSION_BOOTSTRAP_MESSAGE_ID || msg.metadata?.sessionBootstrap === true
        ? { sessionBootstrap: true }
        : {}),
    });
  }

  return result;
}

function currentTodoDigest(sessionId: string): string | undefined {
  const ctx = getTodoListContext(sessionId);
  if (!ctx || ctx.tasks.length === 0) return undefined;
  return renderTodoListDigest(ctx);
}

/**
 * Build the session-bootstrap log message (log[0] shape) carrying a freshly
 * rendered bootstrap. Mid-loop compaction drops the original bootstrap (it sits
 * before the checkpoint and is summarized away); re-injecting a fresh one here
 * restores the MEMORY.md-rendered memory / skills / plugins into the new epoch.
 * The epoch is already being reset, so this adds no extra prefix-cache break.
 */
export function buildSessionBootstrapMessage(bootstrap: string): IMessage {
  return {
    id: SESSION_BOOTSTRAP_MESSAGE_ID,
    role: 'assistant',
    content: bootstrap,
    timestamp: 1,
    metadata: {
      sessionBootstrap: true,
      isPrefixSystem: true,
    },
  };
}

/** fail-closed 的最小占位 Bootstrap：极端路径（日志从未有 bootstrap 且刷新失败）
 *  下保证 epoch 仍以 bootstrap 消息开头，并显式标注「本 epoch 记忆不可用」，
 *  避免无前缀 epoch 静默生成。 */
export function buildMinimalBootstrapFallback(lang: CompactionSettings['lang']): string {
  switch (lang) {
    case 'en':
      return '[Session bootstrap unavailable] This compaction could not refresh memory/project guidance; the compacted context below is still valid.';
    case 'zh-TW':
      return '【會話引導暫不可用】本次壓縮未能重新整理記憶與專案引導，以下為壓縮後的上下文。';
    default:
      return '【会话引导暂不可用】本次压缩未能刷新记忆与项目引导，以下为压缩后的上下文。';
  }
}

/**
 * Build the mid-loop context-compaction config injected into the Agent.
 *
 * When the Agent's round-start estimate exceeds the effective context budget, it
 * calls `handler` with the current log messages; we run the same compaction the
 * UI uses between turns (checkpoint summary + pruning) and return the compacted
 * core messages, which the Agent swaps in as a new context epoch.
 *
 * `refreshBootstrap` (optional) re-reads MEMORY.md and rebuilds the session
 * bootstrap;
 * when it returns a non-empty string, the compacted epoch is prefixed with a
 * fresh bootstrap message so memory stays current across long sessions without
 * breaking the prefix cache (the epoch is reset anyway).
 */
export function createContextCompactionHandler(
  settings: CompactionSettings,
  providerName: ContextProvider,
  sessionId: string,
  refreshBootstrap?: () => Promise<string | null>,
  getAbortSignal?: () => AbortSignal | undefined,
  onCheckpoint?: (commit: MidLoopCompactionCommit) => void | Promise<void>,
  /** 本回合 user 消息 ID（主线程生成）：commit 的回合映射锚点。 */
  turnUserMessageId?: string,
  recordSummaryUsage?: RecordSummaryUsage
): ContextCompactionConfig {
  const hardBudget = effectiveMaxContextTokens(settings, providerName);
  // v4：单一触发线 = 窗口 × 90%（与 maybeGenerateContextCheckpoint 同源）；
  // reject-request 超限兜底保留。
  const triggerTokens = Math.floor(hardBudget * COMPACT_TRIGGER_RATIO);
  return {
    maxContextTokens: triggerTokens,
    handler: async (coreMessages, trigger, turn) => {
      try {
        return await runCompactionHandler(
          settings,
          sessionId,
          coreMessages,
          refreshBootstrap,
          turn?.signal ?? getAbortSignal?.(),
          onCheckpoint,
          { trigger: trigger ?? 'token-limit', ...(turn?.reservedTokens && { reservedTokens: turn.reservedTokens }) },
          turn?.userMessageId ?? turnUserMessageId,
          recordSummaryUsage
        );
      } catch (err) {
        // 用户中断：mid-loop 压缩中飞被 abort → 返回 null 让 Agent 轮循环
        // 优雅收尾（轮首 aborted 检查立即 break），不把取消误报为压缩失败。
        if (err instanceof DOMException && err.name === 'AbortError') {
          return null;
        }
        throw err;
      }
    },
  };
}

async function runCompactionHandler(
  settings: CompactionSettings,
  sessionId: string,
  coreMessages: IMessage[],
  refreshBootstrap: (() => Promise<string | null>) | undefined,
  abortSignal: AbortSignal | undefined,
  onCheckpoint: ((commit: MidLoopCompactionCommit) => void | Promise<void>) | undefined,
  provenance: ContextCheckpointProvenanceOptions,
  turnUserMessageId?: string,
  recordSummaryUsage?: RecordSummaryUsage
): Promise<{ messages: IMessage[]; cacheStats?: ICacheStatistics } | null> {
  if (abortSignal?.aborted) return null;
  const contextMessages = coreMessagesToContextMessages(coreMessages);
  const checkpoint = await maybeGenerateContextCheckpoint(
    settings,
    contextMessages,
    true,
    currentTodoDigest(sessionId),
    abortSignal,
    // mid-loop 压缩：round 首溢出 → token-limit；provider 溢出恢复 → provider-overflow。
    provenance,
    sessionId
  );
  if (abortSignal?.aborted || !checkpoint || !('message' in checkpoint)) {
    return null;
  }
  // 摘要已经生成，提交失败仍有用量。按摘要档单独记账后，不能再并入聊天主请求。
  const tier = checkpoint.modelTier === 'local' ? settings.compactionModel : checkpoint.modelTier;
  const usage = checkpoint.cacheStats && recordSummaryUsage?.(tier, checkpoint.cacheStats);
  // Insert the checkpoint at the planned retention boundary (not at the end)
  // so the recent tool-call tail follows it and stays verbatim in the rebuilt
  // context. Appending at the end would make buildEffectiveContextMessages
  // treat the tail as empty and drop the recent tool calls.
  const withCheckpoint = insertCheckpointAtRetainedBoundary(
    contextMessages,
    checkpoint.message,
    checkpoint.insertIndex
  );

  // PR1：把压缩提交数据交给主线程 Store 持久化（ADR-005）。
  // 必须 await：主线程校验失败则本轮不 replaceLog，避免 worker 已缩容但
  // archive/surface 未提交。
  if (onCheckpoint) {
    // 回合映射锚点：source 区间内、本回合 user 消息之后的 model-visible
    // assistant 回合数。retained 起点落在 worker-only 区域（本回合 assistant ID
    // 不在 archive）时，主线程据此在 UI 数组里按回合顺序定位插入边界。
    let sourceAssistantRoundsInTurn: number | undefined;
    let turnCheckpointMessageId: string | undefined;
    if (turnUserMessageId) {
      let turnStartIndex = contextMessages.findIndex((m) => m.id === turnUserMessageId);
      // In a second fold, the original user row is already in the summary.
      // Count the remaining assistant rounds from the same committed marker.
      if (turnStartIndex < 0) {
        const previous = foldedTurnCheckpoint(contextMessages);
        if (previous) {
          turnStartIndex = previous.index;
          turnCheckpointMessageId = previous.message.id;
        }
      }
      if (turnStartIndex >= 0) {
        sourceAssistantRoundsInTurn = contextMessages
          .slice(turnStartIndex + 1, checkpoint.insertIndex)
          .filter((m) => m.role === 'assistant' && isModelVisibleUiMessage(m))
          .length;
      }
    }
    try {
      await onCheckpoint({
        ...(usage && { subagentCacheStatsByTier: { ...usage } }),
        checkpointMessageId: checkpoint.message.id,
        checkpointMessage: {
          id: checkpoint.message.id,
          role: 'assistant',
          content: checkpoint.message.content,
          timestamp: checkpoint.message.timestamp,
          synthetic: true,
          hidden: true,
          contextCheckpoint: checkpoint.message.contextCheckpoint,
        },
        insertIndex: checkpoint.insertIndex,
        sourceMessageIds: contextMessages
          .slice(0, checkpoint.insertIndex)
          .filter(isModelVisibleUiMessage)
          .map((message) => message.id),
        retainedMessageIds: contextMessages
          .slice(checkpoint.insertIndex)
          .filter(isModelVisibleUiMessage)
          .map((message) => message.id),
        ...(turnUserMessageId ? { turnUserMessageId } : {}),
        ...(turnCheckpointMessageId ? { turnCheckpointMessageId } : {}),
        ...(typeof sourceAssistantRoundsInTurn === 'number'
          ? { sourceAssistantRoundsInTurn }
          : {}),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      console.warn('[compaction] mid-loop 提交被主线程拒绝:', err instanceof Error ? err.message : err);
      return null;
    }
  }

  if (abortSignal?.aborted) return null;
  const compacted = buildEffectiveContextMessages(withCheckpoint);

  // v4/v5：绝不允许「无 Bootstrap 的 epoch」。fallback 链（不依赖是否接线
  // refresher——旧实现无 refresher 时会连日志里已有的冻结 bootstrap 一起丢掉）：
  //   1. 刷新成功 → 全新 Bootstrap（记忆最新）；
  //   2. 刷新失败/为空 → 沿用压缩前日志里的冻结 bootstrap（记忆陈旧一帧，
  //      但前缀结构不蒸发）；
  //   3. 日志里从来没有 bootstrap（极端旧日志 / 空引导会话）→ 最小占位，
  //      fail-closed 保证 epoch 始终以 bootstrap 消息开头且显式标注降级。
  let freshBootstrap: string | null = null;
  if (refreshBootstrap) {
    try {
      const fresh = await refreshBootstrap();
      if (fresh && fresh.trim()) freshBootstrap = fresh.trim();
    } catch {
      // refresh 失败继续走下方兜底（非致命）
    }
  }
  const frozenBootstrap = coreMessages.find(
    (m) => m.metadata?.sessionBootstrap === true || m.id === SESSION_BOOTSTRAP_MESSAGE_ID
  );
  const prefix = freshBootstrap
    ? buildSessionBootstrapMessage(freshBootstrap)
    : (frozenBootstrap ?? buildSessionBootstrapMessage(buildMinimalBootstrapFallback(settings.lang)));
  return {
    messages: compacted[0]?.id === prefix.id ? compacted : [prefix, ...compacted],
    cacheStats: recordSummaryUsage ? undefined : checkpoint.cacheStats,
  };
}
