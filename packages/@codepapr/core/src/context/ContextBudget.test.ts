import { describe, expect, it } from 'vitest';
import {
  buildContextBudgetBreakdown,
  ContextBudgetRejectedError,
  decideContextBudgetAction,
  type ContextBudgetStageTokens,
} from './ContextBudget';
import {
  CONTEXT_FACT_MAX_SUMMARY_CHARS,
  truncateFactSummary as truncateFact,
} from './ContextFacts';

const stages: ContextBudgetStageTokens = {
  stablePrefixTokens: 2_000,
  bootstrapTokens: 1_500,
  toolsTokens: 3_000,
  checkpointTokens: 1_200,
  retainedTailTokens: 20_000,
  currentUserInputTokens: 500,
  suffixTokens: 0,
};

it('distinguishes an upstream model limit from a measured local budget overrun', () => {
  const unknown = new ContextBudgetRejectedError(0, 'heuristic');
  expect(unknown.message).not.toContain('0 token');
  expect(unknown.message).toContain('模型');
  expect(new ContextBudgetRejectedError(321, 'heuristic').message).toContain('321 token');
});

describe('buildContextBudgetBreakdown', () => {
  it('sums all input stages plus output reserve', () => {
    const breakdown = buildContextBudgetBreakdown(stages, 2_000);
    expect(breakdown.totalInputTokens).toBe(28_200);
    expect(breakdown.totalTokens).toBe(30_200);
    expect(breakdown.outputReserveTokens).toBe(2_000);
  });

});

describe('decideContextBudgetAction（v4 单层触发线）', () => {
  const trigger = 60_000;

  it('below the trigger line → none', () => {
    const decision = decideContextBudgetAction({
      breakdown: buildContextBudgetBreakdown(stages, 2_000),
      hardBudgetTokens: trigger,
      estimateSource: 'heuristic',
    });
    expect(decision.action).toBe('none');
    expect(decision.overHardBy).toBe(0);
  });

  it('over the trigger line → compact', () => {
    const decision = decideContextBudgetAction({
      breakdown: buildContextBudgetBreakdown({ ...stages, retainedTailTokens: 90_000 }, 2_000),
      hardBudgetTokens: trigger,
      estimateSource: 'provider',
    });
    expect(decision.action).toBe('compact');
    expect(decision.overHardBy).toBeGreaterThan(0);
  });

  it('over provider limit → emergency-compact', () => {
    const decision = decideContextBudgetAction({
      breakdown: buildContextBudgetBreakdown({ ...stages, retainedTailTokens: 90_000 }, 2_000),
      hardBudgetTokens: trigger,
      providerContextLimitTokens: 80_000,
      estimateSource: 'heuristic',
    });
    expect(decision.action).toBe('emergency-compact');
  });

  it('provider overflow detected → emergency-compact; already attempted → reject-request', () => {
    const breakdown = buildContextBudgetBreakdown(stages, 2_000);
    expect(
      decideContextBudgetAction({
        breakdown,
        hardBudgetTokens: trigger,
        providerOverflowDetected: true,
        estimateSource: 'provider',
      }).action
    ).toBe('emergency-compact');
    expect(
      decideContextBudgetAction({
        breakdown,
        hardBudgetTokens: trigger,
        providerOverflowDetected: true,
        emergencyAlreadyAttempted: true,
        estimateSource: 'provider',
      }).action
    ).toBe('reject-request');
  });

  it('PR2：provider 实测 token 覆盖 heuristic 估算（estimateSource=provider）', () => {
    const heuristic = buildContextBudgetBreakdown(stages, 2_000);
    expect(heuristic.totalTokens).toBeLessThan(trigger);
    // 实测越过触发线 → compact，来源标记 provider。
    const decision = decideContextBudgetAction({
      breakdown: heuristic,
      hardBudgetTokens: trigger,
      providerMeasuredTotalTokens: 70_000,
      estimateSource: 'heuristic',
    });
    expect(decision.action).toBe('compact');
    expect(decision.estimateSource).toBe('provider');
    expect(decision.overHardBy).toBe(12_000);
  });

  it('keeps the output reserve and current suffix when using measured base input', () => {
    const decision = decideContextBudgetAction({
      breakdown: buildContextBudgetBreakdown({ ...stages, suffixTokens: 500 }, 2_000),
      hardBudgetTokens: trigger,
      providerMeasuredTotalTokens: 58_000,
      estimateSource: 'heuristic',
    });
    expect(decision).toEqual({ action: 'compact', overHardBy: 500, estimateSource: 'provider' });
  });
});

describe('fact summary truncation', () => {
  it('caps fact summaries', () => {
    expect(truncateFact('x'.repeat(2_000)).length).toBe(CONTEXT_FACT_MAX_SUMMARY_CHARS);
  });

  it('normalizes whitespace', () => {
    expect(truncateFact('  a\n\n b  ')).toBe('a b');
  });
});
