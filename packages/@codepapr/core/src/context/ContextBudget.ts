/**
 * Context Budget：基于最终请求形态的 token 决策（PR2）。
 *
 * 纯函数，不 import provider：预算输入是各阶段 token 估算 + 阈值，输出是
 * 动作决策。估算来源必须标注（heuristic bytes/4 vs provider usage），
 * 可用时与 provider usage 对账。
 *
 * 决策语义（v4：用户设定的 maxContextTokens 是权威，不按 provider 名义窗口
 * 硬钳制；provider limit 仅作为 overflow 预判，真实 overflow 是实证信号）：
 * - 未超触发线：放行；
 * - 超过触发线（= 窗口 × COMPACT_TRIGGER_RATIO，由调用方传入）：compact；
 * - 超过 provider limit 或检测到 provider overflow：emergency-compact；
 * - emergency 已尝试仍超限：reject-request（调用方终止本轮并给结构化错误）。
 * 旧的 soft/prune-tool-results 分层已随 v4 骨架引擎删除（工具结果只存在于
 * 逐字 tail 内、轮外整体折叠，独立 prune 不再有存在意义）。
 */

export type ContextBudgetAction =
  | 'none'
  | 'compact'
  | 'emergency-compact'
  | 'reject-request';

/**
 * PR2：reject-request 的结构化错误（emergency-compact 已尝试仍超限）。
 * 调用方（主线程 sendMessage）据此终止本轮并给用户结构化提示，
 * 而不是把 raw provider error 展示给用户。
 */
export class ContextBudgetRejectedError extends Error {
  readonly overHardBy: number;
  readonly estimateSource: ContextEstimateSource;

  constructor(overHardBy: number, estimateSource: ContextEstimateSource) {
    super(
      (overHardBy > 0
        ? `上下文超出设定的硬预算 ${overHardBy} token（${estimateSource} 估算）。`
        : '模型拒绝了请求，因为上下文超过其实际窗口。') +
        '请缩短输入、减少附件，或切换到上下文窗口更大的模型。'
    );
    this.name = 'ContextBudgetRejectedError';
    this.overHardBy = overHardBy;
    this.estimateSource = estimateSource;
  }
}

export type ContextEstimateSource = 'heuristic' | 'provider';

/** 各阶段输入 token（估算值，来源由 estimateSource 标注）。 */
export interface ContextBudgetStageTokens {
  /** Immutable Prefix（system prompt / few-shot）。 */
  stablePrefixTokens: number;
  /** Session Bootstrap（memory snapshot / skills / project-graph）。 */
  bootstrapTokens: number;
  /** 工具定义 schema。 */
  toolsTokens: number;
  /** 当前 checkpoint 渲染内容。 */
  checkpointTokens: number;
  /** Retained tail（模型可见历史）。 */
  retainedTailTokens: number;
  /** 当前用户输入。 */
  currentUserInputTokens: number;
  /** 请求续写 suffix（question 答案等）。 */
  suffixTokens: number;
}

export interface ContextBudgetBreakdown extends ContextBudgetStageTokens {
  /** 预留输出额度。 */
  outputReserveTokens: number;
  totalInputTokens: number;
  totalTokens: number;
}

export function buildContextBudgetBreakdown(
  stages: ContextBudgetStageTokens,
  outputReserveTokens: number
): ContextBudgetBreakdown {
  const totalInputTokens =
    stages.stablePrefixTokens +
    stages.bootstrapTokens +
    stages.toolsTokens +
    stages.checkpointTokens +
    stages.retainedTailTokens +
    stages.currentUserInputTokens +
    stages.suffixTokens;
  return {
    ...stages,
    outputReserveTokens,
    totalInputTokens,
    totalTokens: totalInputTokens + outputReserveTokens,
  };
}

export interface ContextBudgetDecisionInput {
  breakdown: ContextBudgetBreakdown;
  /** 压缩触发线（v4：= effectiveMaxContextTokens × COMPACT_TRIGGER_RATIO，
   *  由调用方算好传入；旧 soft/prune 分层已删除）。 */
  hardBudgetTokens: number;
  /** provider 名义上下文窗口（转发网关场景可大于名义值，仅作 overflow 预判）。 */
  providerContextLimitTokens?: number;
  /** 实证信号：provider 已返回 context_length_exceeded。 */
  providerOverflowDetected?: boolean;
  /** 本次溢出已尝试过 emergency-compact（PR3：至多一次重试）。 */
  emergencyAlreadyAttempted?: boolean;
  /** provider 实测的基础输入 token，可加本轮追加历史的估算。
   *  本次请求的临时 suffix 与输出预留仍由 breakdown 提供。 */
  providerMeasuredTotalTokens?: number;
  estimateSource: ContextEstimateSource;
}

export interface ContextBudgetDecision {
  action: ContextBudgetAction;
  /** 超出触发线的 token 数（0 表示未超）。 */
  overHardBy: number;
  estimateSource: ContextEstimateSource;
}

export function decideContextBudgetAction(input: ContextBudgetDecisionInput): ContextBudgetDecision {
  const { breakdown } = input;
  const providerLimit = input.providerContextLimitTokens;
  const measured = input.providerMeasuredTotalTokens;
  const estimateSource = measured !== undefined ? 'provider' : input.estimateSource;
  const totalTokens = measured === undefined
    ? breakdown.totalTokens
    : measured + breakdown.suffixTokens + breakdown.outputReserveTokens;
  const overHardBy = Math.max(0, totalTokens - input.hardBudgetTokens);

  if (input.providerOverflowDetected) {
    return {
      action: input.emergencyAlreadyAttempted ? 'reject-request' : 'emergency-compact',
      overHardBy,
      estimateSource,
    };
  }

  if (overHardBy > 0) {
    if (providerLimit !== undefined && totalTokens > providerLimit) {
      return { action: 'emergency-compact', overHardBy, estimateSource };
    }
    return { action: 'compact', overHardBy, estimateSource };
  }

  return { action: 'none', overHardBy: 0, estimateSource };
}
