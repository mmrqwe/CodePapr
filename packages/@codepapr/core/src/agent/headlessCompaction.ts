/**
 * v4 子代理 headless 压缩：与主会话同一引擎（90% 触发线、骨架、轮内折叠、
 * 一次二级摘要），但**不持久化**——没有 surface epoch / archive checkpoint 行 /
 * bootstrap prime（子代理前缀在 ImmutablePrefix，不在 log），压缩只是内存
 * replaceLog。compactor（internal）不接入：二级摘要是纯 LLM 调用，压缩链
 * 深度因此在结构上封顶为 1（执行器 → compactor），不存在递归压缩。
 */

import { describeLogWireMeta, measureLogWireFootprint } from '../context/wireShape';
import { prepareCompactionSource, renderCompactionBody } from './compactionBudget';
import type { IMessage } from '@codepapr/types';
import {
  COMPACT_TRIGGER_RATIO,
  planSkeletonCompaction,
  SKELETON_SUMMARY_SYSTEM_PROMPTS,
  type CompactionEngineLang,
} from './compactionEngine';
import type { ContextCompactionConfig } from './Agent';

const HEADLESS_PREFIX_PREAMBLE: Record<CompactionEngineLang, string> = {
  'zh-CN': '以下是该子代理更早步骤的压缩骨架（历史背景）；如与后续逐字步骤冲突，以逐字步骤为准。',
  'zh-TW': '以下是該子代理更早步驟的壓縮骨架（歷史背景）；如與後續逐字步驟衝突，以逐字步驟為準。',
  en: 'Below is the compacted skeleton of this sub-agent\'s earlier steps (historical background); if it conflicts with the later verbatim steps, trust the verbatim steps.',
};

export interface HeadlessCompactionParams {
  /** 子代理生效窗口（通常是用户的 maxContextTokens）。 */
  windowTokens: number;
  lang: CompactionEngineLang;
  /** 摘要模型可用的输入额度；它的窗口可能小于执行任务的模型。 */
  summaryInputTokens?: number;
  /** 可选的二级摘要器（compactor 会话）；缺省/失败走确定性截断。 */
  summarize?: (input: string, signal?: AbortSignal) => Promise<string | null>;
  /** 固定前缀开销估算（system prompt 之外的额外注入），token 口径。 */
  fixedOverheadTokens?: number;
}

/** 供 UI 侧 summarizer 复用的系统提示词（与主会话二级摘要同口径）。 */
export const HEADLESS_SUMMARY_PROMPTS = SKELETON_SUMMARY_SYSTEM_PROMPTS;

export function createHeadlessCompaction(
  params: HeadlessCompactionParams
): ContextCompactionConfig {
  const triggerTokens = Math.floor(params.windowTokens * COMPACT_TRIGGER_RATIO);
  return {
    maxContextTokens: triggerTokens,
    handler: async (coreMessages, trigger, turn) => {
      turn?.signal.throwIfAborted();
      const isBootstrap = (m: IMessage) =>
        m.metadata?.sessionBootstrap === true || m.id === 'session-bootstrap';
      const isCheckpoint = (m: IMessage) => m.metadata?.contextCheckpoint === true;
      const bootstrap = coreMessages.filter(isBootstrap);
      const priorCheckpoint = [...coreMessages].reverse().find(isCheckpoint);
      const preamble = HEADLESS_PREFIX_PREAMBLE[params.lang];
      let priorFoldedText =
        typeof priorCheckpoint?.content === 'string' ? priorCheckpoint.content.trim() : '';
      // 已有 checkpoint 包含展示前言，后续轮次只继承正文。
      while (priorFoldedText.startsWith(preamble)) {
        priorFoldedText = priorFoldedText.slice(preamble.length).trimStart();
      }
      const body = coreMessages.filter((m) => !isBootstrap(m) && !isCheckpoint(m));
      const source = prepareCompactionSource(body, priorFoldedText, priorCheckpoint?.metadata?.taskLineStart);
      const wrapper: IMessage = {
        id: 'subagent-cp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        role: 'user',
        content: preamble + '\n\n',
        timestamp: priorCheckpoint?.timestamp ?? body[0]?.timestamp ?? 1,
        metadata: { contextCheckpoint: true },
      };
      const bootstrapSize = measureLogWireFootprint(bootstrap.map(row => describeLogWireMeta(row)));
      const prefix = (params.fixedOverheadTokens ?? 0) + (turn?.reservedTokens ?? 0) +
        Math.ceil(bootstrapSize.wireBytes / 4) + bootstrapSize.imageTokens;
      const fixed = prefix + Math.ceil(describeLogWireMeta({
        ...wrapper, metadata: { ...wrapper.metadata, taskLineStart: triggerTokens * 4 },
      }).bytes / 4);
      const inputTokens = prefix + (priorCheckpoint ? Math.ceil(describeLogWireMeta(priorCheckpoint).bytes / 4) : 0) +
        source.measureRetainedTokens(body[0]?.id ?? '');
      const plan = planSkeletonCompaction({
        ...source,
        acceptsRoundPlan: trigger === 'provider-overflow'
          ? ({ estimatedTokensAfter }) => estimatedTokensAfter < inputTokens : undefined,
        fixedOverheadTokens: fixed,
        triggerTokens,
        summaryInputTokens: Math.min(triggerTokens, params.summaryInputTokens ?? triggerTokens),
        lang: params.lang,
      });
      if (!plan) return null;

      const boundaryIndex = body.findIndex((m) => m.id === plan.boundaryMessageId);
      if (boundaryIndex <= 0) return null;

      let summary: string | null = null;
      if (plan.summaryInput && params.summarize) {
        try {
          summary = (await params.summarize(plan.summaryInput, turn?.signal))?.trim() || null;
        } catch (err) {
          if ((err instanceof DOMException || err instanceof Error) && err.name === 'AbortError') throw err;
        }
        turn?.signal.throwIfAborted();
      }
      const { body: block, taskLineStart } = renderCompactionBody(
        plan, source.priorFoldedText, summary, triggerTokens - fixed - plan.retainedTokens, params.lang, '\n\n',
      );
      if (!block) return null;
      const checkpointMessage: IMessage = {
        ...wrapper,
        content: wrapper.content + block,
        metadata: { ...wrapper.metadata, ...(taskLineStart !== undefined && { taskLineStart }) },
      };
      const messages = [...bootstrap, checkpointMessage, ...body.slice(boundaryIndex)];
      return { messages };
    },
  };
}
