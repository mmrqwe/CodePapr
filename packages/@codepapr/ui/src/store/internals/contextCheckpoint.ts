import type { ICacheStatistics } from '@codepapr/types';
import {
  COMPACT_TRIGGER_RATIO,
  CONTEXT_COMPACTION_VERSION_V4,
  SUMMARY_INPUT_RATIO,
  describeLogWireMeta,
  prepareCompactionSource,
  renderCompactionBody,
  planSkeletonCompaction,
  SKELETON_SUMMARY_SYSTEM_PROMPTS,
  type CompactionEngineLang,
  type SkeletonEntry,
} from '@codepapr/core';
import { createId } from '../../utils/createId';
import {
  computeCheckpointProvenanceRanges,
} from '../../utils/contextSurface';
import {
  getLatestCheckpoint,
  measureWireMetaTokens,
  measureWireTokens,
  renderContextCheckpointContent,
  toCoreCheckpointMessage,
  toCoreTailMessages,
  type ContextCheckpointPayload,
  type ContextMessageLike,
} from '../../utils/contextCompaction';
import { hasUnsettledTodoTasks } from '@codepapr/core';
import { getTodoListContext } from '../../tools/todoListRegistry';
import {
  buildCompactorDefinition,
  resolveEffectiveCompactorTier,
  runCompactorSession,
} from '../../utils/compactorRunner';
import { effectiveMaxContextTokens } from '../../utils/contextLimits';
import { resolveProviderName } from './settingsNormalizer';
import type { CompactionSettings, UIMessage } from './types';

export interface ContextCheckpointProvenanceOptions {
  /** Costs from the running agent that are not in its append-only message log. */
  reservedTokens?: number;
  /** 触发来源；缺省 token-limit（force → manual 由调用方传入）。 */
  trigger?: import('@codepapr/types').CompactionTrigger;
  /** 目标 generation（主线程可在生成前读取最新 surface 得出）。 */
  generation?: number;
  parentGeneration?: number;
}

export type ContextCheckpointResult = {
  message: UIMessage;
  cacheStats?: ICacheStatistics;
  modelTier: 'primary' | 'fast' | 'local';
  insertIndex: number;
} | null;

function engineLang(lang: CompactionSettings['lang']): CompactionEngineLang {
  return lang === 'en' ? 'en' : lang === 'zh-TW' ? 'zh-TW' : 'zh-CN';
}


/**
 * 生成 v4 检查点（骨架优先引擎；见 core compactionEngine.ts）。
 *
 * 触发只有一条线：usage ≥ 窗口 × 90%（force 表示手动/溢出恢复）。产物装配：
 *   prior 摘要文本 → 骨架行 → [当前任务] 行 + 活动行 →（可选）二级摘要替换
 * 前三者；todo digest 作为 pinned 信息独立附在块尾。确定性装配装不下时才调用
 * 一次 LLM 摘要（输入已预瘦身，失败走 deterministicSummary 截断，绝不递归）。
 */
export async function maybeGenerateContextCheckpoint(
  settings: CompactionSettings,
  messages: UIMessage[],
  force?: boolean,
  todoDigest?: string,
  abortSignal?: AbortSignal,
  provenance?: ContextCheckpointProvenanceOptions,
  /** TodoList 权威状态查询需要 session id（缺省则跳过 pinned 清单）。 */
  sessionId?: string
): Promise<ContextCheckpointResult> {
  const hardBudget = effectiveMaxContextTokens(settings, resolveProviderName(settings));
  const triggerTokens = Math.max(0, Math.floor(hardBudget * COMPACT_TRIGGER_RATIO) - (provenance?.reservedTokens ?? 0));

  const contextMessages = messages as readonly ContextMessageLike[];
  const priorCheckpoint = getLatestCheckpoint(contextMessages);
  const tailStart = priorCheckpoint ? priorCheckpoint.index + 1 : 0;
  const tailUI = contextMessages.slice(tailStart);
  // worker log 注入的 session-bootstrap：前缀缓存资产，不计入压缩源，只算固定开销。
  const bootstrapUI = tailUI.filter((m) => m.sessionBootstrap);
  if (priorCheckpoint && contextMessages[0]?.sessionBootstrap) bootstrapUI.unshift(contextMessages[0]);
  const compactableUI = tailUI.filter((m) => !m.sessionBootstrap);
  // Carry the summary body, then render the current instructions and live task list once.
  // The previous wire cost still includes its full preamble and frozen task list.
  const prior = priorCheckpoint?.payload;
  const priorText = prior?.renderedContent || prior?.summary || '';
  const priorFoldedText = (prior?.version === CONTEXT_COMPACTION_VERSION_V4 ? prior.summary || priorText : priorText).trim();
  const priorTokens = priorCheckpoint ? measureWireTokens([toCoreCheckpointMessage(
    priorCheckpoint.message.id, priorCheckpoint.message.timestamp, priorCheckpoint.payload,
  )]) : 0;
  const coreTail = toCoreTailMessages(compactableUI);
  const tailMeta = coreTail.map(message => describeLogWireMeta(message));
  const bootstrapTokens = measureWireTokens(toCoreTailMessages(bootstrapUI));
  const effectiveTokens = priorTokens + measureWireMetaTokens(tailMeta) + bootstrapTokens;
  if (!force && effectiveTokens < triggerTokens) {
    return null;
  }

  const todoContext = sessionId ? getTodoListContext(sessionId) : undefined;
  const resumableTodoDigest =
    todoContext && hasUnsettledTodoTasks(todoContext)
      ? todoDigest?.trim() || undefined
      : undefined;

  // Include the serialized checkpoint wrapper, preamble, pinned todos and bootstrap.
  const overheadText = renderContextCheckpointContent('', settings.lang, resumableTodoDigest);
  const checkpointId = createId();
  const checkpointSize = (renderedContent: string, modelName: string, generatedAt: number, taskLineStart?: number) =>
    measureWireTokens([toCoreCheckpointMessage(checkpointId, generatedAt, {
      renderedContent, generatedAt, modelName, taskLineStart,
    })]);
  const fixedOverheadTokens = checkpointSize(overheadText, 'local-checkpoint', Date.now(), triggerTokens * 4) +
    bootstrapTokens;
  const source = prepareCompactionSource(coreTail, priorFoldedText, prior?.taskLineStart, tailMeta);
  const plan = planSkeletonCompaction({
    ...source,
    acceptsRoundPlan: ({ estimatedTokensAfter }) => estimatedTokensAfter < effectiveTokens,
    fixedOverheadTokens,
    triggerTokens,
    summaryInputTokens: Math.floor(Math.min(hardBudget, settings.compactorMaxContextTokens ?? hardBudget) * SUMMARY_INPUT_RATIO),
    lang: engineLang(settings.lang),
  });
  if (!plan) {
    return null;
  }

  const retainedAt = tailUI.findIndex((m) => m.id === plan.boundaryMessageId);
  const boundaryInTail = coreTail.findIndex((m) => m.id === plan.boundaryMessageId);
  if (retainedAt <= 0 || boundaryInTail <= 0) {
    return null;
  }
  const insertIndex = tailStart + retainedAt;
  const sourceMessages = coreTail.slice(0, boundaryInTail);

  const lang = engineLang(settings.lang);
  let summaryText: string | null = null;
  let modelName = 'local-checkpoint';
  let modelTier: ContextCheckpointPayload['modelTier'] = 'local';
  let degradeReason: string | undefined;
  let cacheStats: ICacheStatistics | undefined;

  if (plan.needsSummary) {
    const compactorTier = resolveEffectiveCompactorTier(settings);
    const baseModel = settings.model.trim();
    const canRunLlm =
      settings.compactionModel === 'fast'
        ? settings.fastModelEnabled && settings.fastModel.trim().length > 0
        : true;
    if (canRunLlm && plan.summaryInput) {
      const definition = {
        ...buildCompactorDefinition({
          settings,
          lang,
          baseModel,
        }),
        prompt: SKELETON_SUMMARY_SYSTEM_PROMPTS[lang],
      };
      try {
        const result = await runCompactorSession({
          definition,
          prompt: plan.summaryInput,
          settings,
          baseModel,
          lang,
          abortSignal,
        });
        cacheStats = result.cacheStats;
        const content = result.content?.trim();
        if (content) {
          summaryText = content;
          modelName = compactorTier === 'fast' ? settings.fastModel.trim() : baseModel;
          modelTier = compactorTier;
        } else {
          degradeReason = 'summary_empty_output';
        }
      } catch (err) {
        // 用户中断必须上抛（全仓取消约定：AbortError 原样传播）。
        if (err instanceof DOMException && err.name === 'AbortError') {
          throw err;
        }
        degradeReason = 'summary_failed';
        console.warn('[checkpoint] 二级摘要失败，走确定性截断降级:', err);
      }
    } else {
      degradeReason = plan.summaryInput ? 'compactor_unavailable' : 'insufficient_summary_budget';
    }
  }

  const timestamp = Date.now();
  const overhead = checkpointSize(overheadText, modelName, timestamp, plan.questionLine ? triggerTokens * 4 : undefined);
  const { body, taskLineStart } = renderCompactionBody(
    plan, source.priorFoldedText, summaryText, triggerTokens - overhead - bootstrapTokens - plan.retainedTokens, lang,
  );
  if (!body) return null;
  const renderedContent = renderContextCheckpointContent(body, settings.lang, resumableTodoDigest);
  const checkpointTokens = checkpointSize(renderedContent, modelName, timestamp, taskLineStart);
  const retainedTokens = measureWireMetaTokens(tailMeta.slice(boundaryInTail));
  const tokensAfter = checkpointTokens + retainedTokens + bootstrapTokens;
  // 无效缩容（含 force）：不改 active surface（commit 校验同口径兜底）。
  if (tokensAfter >= effectiveTokens) {
    return null;
  }

  const compactionId = createId();
  const ranges = computeCheckpointProvenanceRanges(
    messages as readonly ContextMessageLike[],
    insertIndex
  );
  const skeleton: SkeletonEntry[] = plan.skeleton;

  return {
    message: {
      id: checkpointId,
      role: 'assistant',
      content: '',
      synthetic: true,
      hidden: true,
      timestamp,
      contextCheckpoint: {
        version: CONTEXT_COMPACTION_VERSION_V4,
        summary: body,
        renderedContent,
        sourceMessageCount: sourceMessages.length,
        sourceChars: sourceMessages.reduce((sum, m) => sum + (m.content?.length ?? 0), 0),
        generatedAt: timestamp,
        modelName,
        modelTier,
        todoDigest: todoDigest?.trim() || undefined,
        // v4 结构化块（审计与 UI 识别用；summary/renderedContent 是模型可见文本）
        skeleton,
        summaryBlock: plan.needsSummary ? body : undefined,
        activityText: plan.activityText || undefined,
        ...(taskLineStart !== undefined && { taskLineStart }),
        compactionId,
        generation: provenance?.generation,
        parentGeneration: provenance?.parentGeneration,
        trigger: provenance?.trigger ?? (force ? 'manual' : 'token-limit'),
        sourceStartMessageId: ranges.sourceStartMessageId,
        sourceEndMessageId: ranges.sourceEndMessageId,
        retainedTailStartMessageId: ranges.retainedTailStartMessageId,
        retainedMessageCount: ranges.retainedMessageCount,
        tokenStats: {
          estimatedTokensBefore: effectiveTokens,
          estimatedTokensAfter: tokensAfter,
          sourceTokens: measureWireMetaTokens(tailMeta.slice(0, boundaryInTail)),
          checkpointTokens,
        },
        summaryInfo:
          modelTier === 'local'
            ? { kind: 'local-fallback', failureCode: degradeReason ?? 'deterministic-skeleton' }
            : { kind: 'llm', model: modelName },
      },
    },
    cacheStats,
    modelTier,
    insertIndex,
  };
}
