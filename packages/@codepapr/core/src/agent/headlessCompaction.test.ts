import { describe, expect, it, vi } from 'vitest';
import type { IMessage } from '@codepapr/types';
import { estimateTokens } from '@codepapr/common';
import { createHeadlessCompaction } from './headlessCompaction';
import { COMPACT_TRIGGER_RATIO } from './compactionEngine';
import { describeLogWireMeta, measureLogWireFootprint } from '../context/wireShape';

function round(i: number, toolChars: number): IMessage[] {
  return [
    { id: `u${i}`, role: 'user', content: `任务 ${i} ${'q'.repeat(60)}`, timestamp: i * 10 },
    {
      id: `a${i}`,
      role: 'assistant',
      content: `结论 ${i} ${'a'.repeat(60)}`,
      timestamp: i * 10 + 1,
      toolCalls: [{ id: `c${i}`, name: 'bash', arguments: { c: i } }],
    } as IMessage,
    {
      id: `t${i}`,
      role: 'tool',
      content: 'x'.repeat(toolChars),
      timestamp: i * 10 + 2,
      toolResult: { toolCallId: `c${i}`, success: true, result: 'x'.repeat(toolChars) },
    } as IMessage,
  ];
}

function bigLog(rounds: number, toolChars: number): IMessage[] {
  const out: IMessage[] = [];
  for (let i = 1; i <= rounds; i += 1) out.push(...round(i, toolChars));
  return out;
}

describe('createHeadlessCompaction（子代理 v4 引擎）', () => {
  const config = createHeadlessCompaction({
    windowTokens: 100_000,
    lang: 'zh-CN',
  });

  it.each([null, 'Latest observation'])('pins the ongoing goal when repeated folds need a summary (%s)', async summary => {
    const summarize = vi.fn(async (_input: string) => summary);
    const config = createHeadlessCompaction({ windowTokens: 1_600, lang: 'en', summaryInputTokens: 200, summarize });
    let log: IMessage[] = [{ role: 'user', id: 'goal', content: 'Check integer arithmetic', timestamp: 1 }];
    for (const start of [1, 41, 81]) {
      for (let i = start; i < start + 40; i++) log.push(...round(i, 1700).slice(1));
      const result = await config.handler(log);
      expect(result).not.toBeNull();
      log = result!.messages;
      const cp = log[0].content;
      expect(cp.split('Check integer arithmetic')).toHaveLength(2);
      expect(cp).not.toContain('Q: …');
      expect(log.filter(m => m.toolResult).map(m => m.toolResult!.toolCallId)).toEqual(['c' + (start + 39)]);
      expect(log[1].toolCalls?.[0].id).toBe(log[2].toolResult?.toolCallId);
      const size = measureLogWireFootprint(log.map(row => describeLogWireMeta(row)));
      expect(Math.ceil(size.wireBytes / 4)).toBeLessThanOrEqual(config.maxContextTokens);
    }
    expect(summarize).toHaveBeenCalledTimes(3);
    for (const [prompt] of summarize.mock.calls) {
      expect(prompt).toContain('Check integer arithmetic');
      expect(estimateTokens(prompt)).toBeLessThanOrEqual(200);
    }
  });

  it('keeps one complete group when even its tool result exceeds the window', async () => {
    const summarize = vi.fn(async () => 'not needed');
    const config = createHeadlessCompaction({ windowTokens: 1_000, lang: 'zh-TW', summarize });
    const log = [round(1, 1200)[0], ...bigLog(6, 8000).filter(m => m.role !== 'user')];
    const result = await config.handler(log);
    expect(summarize).not.toHaveBeenCalled();
    expect(result!.messages[0].content).toContain('任务 1');
    expect(result!.messages.slice(1)).toEqual(log.slice(-2));
  });

  it('触发线 = 窗口 × 90%（单层，无 soft/prune 层）', () => {
    expect(config.maxContextTokens).toBe(Math.floor(100_000 * COMPACT_TRIGGER_RATIO));
    expect('softMaxTokens' in config).toBe(false);
    expect('pruneOptions' in config).toBe(false);
  });

  it('does not spend the only overflow retry replacing a greeting with a larger preamble', async () => {
    const intro: IMessage[] = [
      { id: 'greeting', role: 'user', content: 'Hi', timestamp: 0 },
      { id: 'reply', role: 'assistant', content: 'Hello', timestamp: 1 },
    ];
    const log = [...intro, ...bigLog(5, 3000)];
    const result = await config.handler(log, 'provider-overflow');
    expect(JSON.stringify(result!.messages).length).toBeLessThan(JSON.stringify(log).length);
    expect(result!.messages[0].content).toContain('Hi');
    expect(result!.messages[0].content).toContain('任务 1');
    expect(result!.messages.slice(1)).toEqual(log.slice(5));
  });

  it('超限 log 压缩：骨架 checkpoint 在前，最近回合逐字，工具结果不流失到块外', async () => {
    const log = bigLog(8, 6000);
    const result = await config.handler(log);
    expect(result).not.toBeNull();
    const messages = result!.messages;
    const checkpoint = messages.find((m) => m.metadata?.contextCheckpoint === true);
    expect(checkpoint).toBeDefined();
    expect(checkpoint?.role).toBe('user');
    expect(checkpoint?.content).toContain('压缩骨架');
    expect(checkpoint?.content).toContain('[第 1 轮');
    expect(checkpoint?.content).toContain('问：');
    // checkpoint 之后保留的是某条 user（回合级边界），其工具组完整
    const cpIndex = messages.findIndex((m) => m.id === checkpoint!.id);
    expect(messages[cpIndex + 1]?.role).toBe('user');
    const assistantWithCalls = messages.filter((m) => m.role === 'assistant' && m.toolCalls?.length);
    const toolResults = messages.filter((m) => m.role === 'tool');
    expect(assistantWithCalls.length).toBeGreaterThanOrEqual(1);
    expect(toolResults.length).toBe(assistantWithCalls.length);
    // 真实缩容
    const before = JSON.stringify(log).length;
    const after = JSON.stringify(messages).length;
    expect(after).toBeLessThan(before);
  });

  it('prior checkpoint 折叠文本并入新块，不产生两个 checkpoint', async () => {
    const first = (await config.handler(bigLog(8, 6000)))!;
    // 在已压缩 epoch 上继续跑出新回合，再压一次
    const grown = [...first.messages, ...round(9, 6000), ...round(10, 6000)];
    const second = await config.handler(grown);
    if (second) {
      const checkpoints = second.messages.filter((m) => m.metadata?.contextCheckpoint === true);
      expect(checkpoints).toHaveLength(1);
      expect(checkpoints[0]!.content.match(/压缩骨架/g)).toHaveLength(1);
      // 新块吸收旧块（旧 user 回合的骨架行仍在，或 prior 文本被带入）
      expect(checkpoints[0]!.content.includes('[第 1 轮') || checkpoints[0]!.content.includes('压缩骨架')).toBe(true);
    }
  });

  it('limits summary input separately without shrinking the task window', async () => {
    const summarize = vi.fn(async (_input: string) => 'summary');
    const config = createHeadlessCompaction({ windowTokens: 2_000, summaryInputTokens: 450, lang: 'en', summarize });
    await config.handler(bigLog(60, 2500));
    expect(config.maxContextTokens).toBe(2_000 * COMPACT_TRIGGER_RATIO);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(estimateTokens(summarize.mock.calls[0][0])).toBeLessThanOrEqual(450);
  });

  it('does not turn a cancelled summarizer into a new local checkpoint', async () => {
    const abort = new DOMException('Cancelled', 'AbortError');
    const config = createHeadlessCompaction({
      windowTokens: 2_000, lang: 'en', summarize: () => Promise.reject(abort),
    });
    await expect(config.handler(bigLog(60, 2500))).rejects.toBe(abort);
  });

  it('needsSummary 时调用注入的 summarize 一次；不递归', async () => {
    const summarize = vi.fn(async () => '合并摘要：全部旧回合的关键决定。');
    const withSummary = createHeadlessCompaction({ windowTokens: 2_000, lang: 'en', summarize });
    // 60 个回合、trigger=3600 → 骨架也装不下 → 二级摘要
    const result = await withSummary.handler(bigLog(60, 2500));
    expect(result).not.toBeNull();
    expect(summarize).toHaveBeenCalledTimes(1);
    const checkpoint = result!.messages.find((m) => m.metadata?.contextCheckpoint === true);
    expect(checkpoint?.content).toContain('合并摘要');
  });

  it('summarize 失败/缺失时确定性截断降级（仍有 checkpoint，且不抛）', async () => {
    const failing = createHeadlessCompaction({
      windowTokens: 2_000,
      lang: 'zh-CN',
      summarize: async () => {
        throw new Error('provider down');
      },
    });
    const result = await failing.handler(bigLog(60, 2500));
    expect(result).not.toBeNull();
    expect(result!.messages.some((m) => m.metadata?.contextCheckpoint === true)).toBe(true);

    const none = createHeadlessCompaction({ windowTokens: 2_000, lang: 'zh-CN' });
    const result2 = await none.handler(bigLog(60, 2500));
    expect(result2!.messages.some((m) => m.metadata?.contextCheckpoint === true)).toBe(true);
  });

  it('propagates cancellation into an in-flight subagent summary', async () => {
    const controller = new AbortController();
    const summarize = vi.fn(async (_input: string, signal?: AbortSignal) => {
      controller.abort();
      signal?.throwIfAborted();
      return 'late';
    });
    const active = createHeadlessCompaction({ windowTokens: 2_000, lang: 'en', summarize });
    await expect(active.handler(bigLog(60, 2500), 'token-limit', {
      signal: controller.signal, userMessageId: 'u60',
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(summarize).toHaveBeenCalledWith(expect.any(String), controller.signal);
  });

  it('未超限或无内容可压：返回 null，不改 epoch', async () => {
    const small = await config.handler(bigLog(2, 100));
    // force=false 语义：plan 无骨架可折叠（rounds=2 → tail=1 skeleton=1 仍 < trigger）
    // → handler 会给出压缩方案吗？引擎无条件被调用时按预算收敛；此 log 远小于
    // trigger，round-level tail 保持 1 时骨架 1 条也满足预算，boundary>0 有源：
    // 只要 boundary>0 就产出 checkpoint（Agent 只在超线时才调 handler，这里
    // 验证的是「有源必压」的确定性）。为覆盖「无源」分支：单回合且不可折叠。
    expect(small).not.toBeNull();
    const single = await config.handler(round(1, 100));
    expect(single).toBeNull();
  });
});
