import { describe, it, expect } from 'vitest';
import type { IMessage } from '@codepapr/types';
import {
  resolveToolContextMode,
  resolveToolContextOverrides,
  summarizeToolOutput,
  prepareHistorySummary,
  applyHistoryToolSummaries,
  headTailPreview,
  TOOL_SUMMARY_METADATA_KEY,
  DEFAULT_SUMMARY_MAX_CHARS,
  DEFAULT_AUTO_THRESHOLD_CHARS,
  DEFAULT_TOOL_CONTEXT_OVERRIDES,
  type ToolContextConfig,
} from './toolOutputSummary';

function makeConfig(overrides: Partial<ToolContextConfig> = {}): ToolContextConfig {
  return {
    defaultMode: 'auto',
    overrides: {},
    summaryMaxChars: DEFAULT_SUMMARY_MAX_CHARS,
    autoThresholdChars: DEFAULT_AUTO_THRESHOLD_CHARS,
    ...overrides,
  };
}

describe('resolveToolContextMode', () => {
  it('returns full for protected tools', () => {
    const config = makeConfig({ defaultMode: 'summary' });
    expect(resolveToolContextMode('question', config)).toBe('full');
    expect(resolveToolContextMode('todo', config)).toBe('full');
    expect(resolveToolContextMode('skill', config)).toBe('full');
  });

  it('uses overrides when present', () => {
    const config = makeConfig({ overrides: { bash: 'summary' } });
    expect(resolveToolContextMode('bash', config)).toBe('summary');
  });

  it('falls back to defaultMode for tools without override', () => {
    const config = makeConfig({ defaultMode: 'full' });
    expect(resolveToolContextMode('bash', config)).toBe('full');
    expect(resolveToolContextMode('read', config)).toBe('full');
    expect(resolveToolContextMode('unknown_tool', config)).toBe('full');
  });

  it('task is not protected: follows defaultMode and overrides', () => {
    expect(resolveToolContextMode('task', makeConfig({ defaultMode: 'summary' }))).toBe('summary');
    expect(resolveToolContextMode('task', makeConfig({ defaultMode: 'full' }))).toBe('full');
    expect(
      resolveToolContextMode('task', makeConfig({ defaultMode: 'full', overrides: { task: 'auto' } }))
    ).toBe('auto');
  });
});

describe('resolveToolContextOverrides', () => {
  it('provides auto baseline for heavy tools and full for task', () => {
    const merged = resolveToolContextOverrides({});
    expect(merged.lsp).toBe('auto');
    expect(merged.git).toBe('auto');
    expect(merged.diagnostics).toBe('auto');
    expect(merged.graph).toBe('auto');
    expect(merged.bash).toBe('auto');
    expect(merged.browser).toBe('auto');
    expect(merged.webfetch).toBe('auto');
    expect(merged.task).toBe('full');
  });

  it('user overrides win over the built-in baseline', () => {
    const merged = resolveToolContextOverrides({ git: 'full', task: 'summary' });
    expect(merged.git).toBe('full');
    expect(merged.task).toBe('summary');
    expect(merged.lsp).toBe('auto');
  });

  it('baseline matches the settings UI category grouping', () => {
    for (const tool of ['bash', 'browser', 'webfetch', 'graph', 'lsp', 'diagnostics', 'git']) {
      expect(DEFAULT_TOOL_CONTEXT_OVERRIDES[tool]).toBe('auto');
    }
    expect(DEFAULT_TOOL_CONTEXT_OVERRIDES.task).toBe('full');
  });
});

describe('headTailPreview', () => {
  it('shows a single block when output is short', () => {
    const preview = headTailPreview('a\nb\nc');
    expect(preview).toContain('全文 3 行:');
    expect(preview).toContain('a\nb\nc');
  });

  it('shows head and tail for long output', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line${i + 1}`);
    const preview = headTailPreview(lines.join('\n'));
    expect(preview).toContain('前 3 行:');
    expect(preview).toContain('line1');
    expect(preview).toContain('后 3 行:');
    expect(preview).toContain('line20');
    expect(preview).not.toContain('line10');
  });
});

describe('summarizeToolOutput', () => {
  it('preserves command status and the ends of both output channels', () => {
    const result = {
      status: 1, timedOut: false, stdout: 'building\n'.repeat(5_000) + 'build failed',
      stderr: 'error TS1000\n' + 'trace\n'.repeat(500) + 'final diagnostic',
    };
    const summary = summarizeToolOutput('bash', { command: 'npm test' }, result, true, 500);
    expect(summary).toContain('[bash] ✗');
    expect(summary).toContain('退出码 1');
    for (const line of ['building', 'build failed', 'error TS1000', 'final diagnostic']) {
      expect(summary).toContain(line);
    }
    expect(summary).not.toContain('全文 1 行');
    const timed = summarizeToolOutput('bash', {}, { ...result, status: null, timedOut: true }, true, 100);
    expect(timed).toContain('✗');
    expect(timed).toContain('超时');
    expect(summarizeToolOutput('bash', {}, { ...result, status: 0 }, true, 100)).toContain('✓');
    const oneLine = summarizeToolOutput('bash', { command: 'test' }, {
      status: 2, stdout: 'START' + 'x'.repeat(1_000) + 'END', stderr: 'ERROR' + '.'.repeat(1_000) + 'FAILED',
    }, true, 500);
    for (const token of ['START', 'END', 'ERROR', 'FAILED']) expect(oneLine).toContain(token);
  });

  it('uses the actual selected file text and marks partial reads', () => {
    const result = {
      path: '目录/说明.md', startLine: 11, endLine: 22, totalLines: 300, truncatedByRange: true,
      content: Array.from({ length: 12 }, (_, i) => 'line-' + (11 + i)).join('\n'),
    };
    const summary = summarizeToolOutput('read', { path: result.path, aroundLine: 15 }, result, true, 500);
    for (const token of [result.path, '12 行', 'L11-22', '300', 'line-11', 'line-22', '截断']) {
      expect(summary).toContain(token);
    }
    expect(summary).not.toContain('line-17');
  });

  it('counts structured grep/glob results and flags incomplete or degraded search', () => {
    const matches = Array.from({ length: 10 }, (_, line) => ({ path: '目录/示例.ts', line: line + 1, preview: 'TODO ' + line }));
    const summary = summarizeToolOutput('grep', { query: 'TODO', semantic: true }, {
      matches, truncated: true, skippedFiles: 4, degraded: true,
    }, true, 500);
    for (const token of ['10 条匹配', '目录/示例.ts:1', 'TODO 0', '截断', '跳过 4', '降级']) {
      expect(summary).toContain(token);
    }
    expect(summary).not.toContain('TODO 9');
    const symbols = [{ name: 'foo', relativePath: 'a.ts', line: 3 }, { name: 'bar', relativePath: 'b.ts', line: 5 }];
    const semantic = summarizeToolOutput('grep', { semantic: true }, { symbols }, true, 500);
    expect(semantic).toContain('2 条匹配');
    expect(semantic).toContain('b.ts:5');
    expect(semantic).toContain('bar');
    expect(summarizeToolOutput('glob', {}, { matches: [] }, true, 500)).toContain('0 个文件');
    const glob = summarizeToolOutput('glob', {}, { matches: [{ path: 'src', isDir: true }, { path: 'a.ts' }] }, true, 500);
    expect(glob).toContain('1 个文件');
    expect(glob).toContain('1 个目录');
    expect(glob).toContain('a.ts');
    expect(summarizeToolOutput('grep', {}, { error: 'cancelled' }, false, 500)).not.toContain('条匹配');
  });

  it('keeps valid unicode within the complete card budget, including the spill pointer', () => {
    const path = '.CodePapr/tool-output/中文📁.txt';
    for (const limit of [1, 2, 48, 100, 150, 500]) {
      const summary = prepareHistorySummary({
        toolName: 'read', args: { path: '示例😀' }, result: '😀'.repeat(1000),
        originalChars: 2000, success: true, spilledPath: path,
      }, makeConfig({ defaultMode: 'summary', summaryMaxChars: limit }))!;
      expect(summary.length).toBeLessThanOrEqual(limit);
      expect(summary).not.toMatch(/[\uD800-\uDFFF]/u);
      if (limit >= path.length) expect(summary).toContain(path);
    }
  });

  it('summarizes bash output with head and tail', () => {
    const output = Array.from({ length: 20 }, (_, i) => `out${i + 1}`).join('\n');
    const summary = summarizeToolOutput('bash', { command: 'npm run build' }, output, true, 500);
    expect(summary).toContain('[bash] ✓ | npm run build');
    expect(summary).toContain('20 行');
    expect(summary).toContain('out1');
    expect(summary).toContain('out20');
  });

  it('summarizes failed bash output', () => {
    const summary = summarizeToolOutput('bash', { command: 'npm test' }, { error: 'Test failed' }, false, 500);
    expect(summary).toContain('✗');
  });

  it('summarizes read output with relativePath and range suffix', () => {
    const summary = summarizeToolOutput(
      'read',
      { relativePath: 'src/main.ts', startLine: 10, endLine: 40 },
      'line1\nline2\nline3',
      true,
      500
    );
    expect(summary).toContain('[read] ✓ | src/main.ts (L10-40)');
    expect(summary).toContain('3 行');
  });

  it('summarizes read output with symbol suffix', () => {
    const summary = summarizeToolOutput(
      'read',
      { relativePath: 'src/main.ts', symbol: 'buildAll' },
      'code',
      true,
      500
    );
    expect(summary).toContain('(symbol: buildAll)');
  });

  it('falls back to legacy path arg names', () => {
    const summary = summarizeToolOutput('read', { path: 'old.ts' }, 'x', true, 500);
    expect(summary).toContain('old.ts');
  });

  it('summarizes write output', () => {
    const summary = summarizeToolOutput(
      'write',
      { relativePath: 'src/utils.ts', content: 'hello world' },
      'OK',
      true,
      500
    );
    expect(summary).toContain('[write] ✓ | src/utils.ts');
    expect(summary).toContain('11 字符');
  });

  it('summarizes edit output with old/new char counts', () => {
    const summary = summarizeToolOutput(
      'edit',
      { relativePath: 'src/a.ts', search: 'foo', replace: 'barbaz' },
      'OK',
      true,
      500
    );
    expect(summary).toBe('[edit] ✓ | src/a.ts | -3/+6 字符');
  });

  it('summarizes patch output with file/block/char stats', () => {
    const summary = summarizeToolOutput(
      'patch',
      {
        patches: [
          { relativePath: 'a.ts', search: 'xx', replace: 'yyyy' },
          { relativePath: 'a.ts', search: 'z', replace: 'w' },
          { relativePath: 'b.ts', search: 'q', replace: '' },
        ],
      },
      'OK',
      true,
      500
    );
    expect(summary).toBe('[patch] ✓ | 2 个文件 / 3 块 | -4/+5 字符');
  });

  it('summarizes grep output using query arg', () => {
    const summary = summarizeToolOutput(
      'grep',
      { query: 'TODO' },
      'file1.ts:1: TODO fix\nfile2.ts:5: TODO cleanup',
      true,
      500
    );
    expect(summary).toContain('[grep] ✓ | TODO');
    expect(summary).toContain('2 条匹配');
  });

  it('marks semantic grep', () => {
    const summary = summarizeToolOutput('grep', { query: 'Agent', semantic: true }, 'a\nb', true, 500);
    expect(summary).toContain('(语义)');
  });

  it('summarizes glob output using query arg', () => {
    const summary = summarizeToolOutput('glob', { query: '**/*.ts' }, 'src/a.ts\nsrc/b.ts', true, 500);
    expect(summary).toContain('[glob] ✓ | **/*.ts');
    expect(summary).toContain('2 个文件');
  });

  it('summarizes browser output', () => {
    const summary = summarizeToolOutput(
      'browser',
      { action: 'navigate', url: 'https://example.com' },
      'Page loaded',
      true,
      500
    );
    expect(summary).toContain('[browser]');
    expect(summary).toContain('navigate');
    expect(summary).toContain('https://example.com');
  });

  it('summarizes task output previewing the subagent answer', () => {
    const content = Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join('\n');
    const summary = summarizeToolOutput(
      'task',
      { agent: 'explore', prompt: 'find X' },
      { agent: 'explore', content, steps: [{ name: 'grep' }, { name: 'read' }, { name: 'read' }] },
      true,
      500
    );
    expect(summary).toContain('[task] ✓ | explore | 3 步');
    expect(summary).toContain('20 行');
    expect(summary).toContain('line1');
    expect(summary).toContain('line20');
    expect(summary).not.toContain('line10');
  });

  it('summarizes failed task output without content field', () => {
    const summary = summarizeToolOutput(
      'task',
      { agent: 'explore' },
      { error: 'Sub-agent execution timed out (60s)' },
      false,
      500
    );
    expect(summary).toContain('[task] ✗ | explore');
    expect(summary).toContain('timed out');
  });

  it('summarizes unknown tools generically', () => {
    const summary = summarizeToolOutput('custom_tool', { foo: 'bar' }, 'some output', true, 500);
    expect(summary).toContain('[custom_tool]');
    expect(summary).toContain('✓');
  });

  it('respects maxChars limit', () => {
    const summary = summarizeToolOutput('bash', { command: 'echo test' }, 'x'.repeat(1000), true, 50);
    expect(summary.length).toBeLessThanOrEqual(51);
  });
});

describe('prepareHistorySummary', () => {
  const input = {
    toolName: 'bash',
    args: { command: 'ls' },
    result: 'file1\nfile2',
    success: true,
    originalChars: 11,
  };

  it('returns undefined in full mode', () => {
    const config = makeConfig({ defaultMode: 'full' });
    expect(prepareHistorySummary(input, config)).toBeUndefined();
  });

  it('returns a frozen summary in summary mode', () => {
    const config = makeConfig({ defaultMode: 'summary' });
    const summary = prepareHistorySummary(input, config);
    expect(summary).toContain('[bash]');
  });

  it('auto mode: small output stays full (undefined)', () => {
    const config = makeConfig({ autoThresholdChars: 100 });
    expect(prepareHistorySummary(input, config)).toBeUndefined();
  });

  it('auto mode: large output gets summarized', () => {
    const config = makeConfig({ autoThresholdChars: 10 });
    const summary = prepareHistorySummary({ ...input, originalChars: 100 }, config);
    expect(summary).toContain('[bash]');
  });

  it('protected tools never get a summary', () => {
    const config = makeConfig({ defaultMode: 'summary' });
    expect(
      prepareHistorySummary({ ...input, toolName: 'question', originalChars: 10_000 }, config)
    ).toBeUndefined();
  });

  it('task keeps full text with the built-in baseline even when large', () => {
    const config = makeConfig({
      defaultMode: 'full',
      overrides: resolveToolContextOverrides({}),
    });
    expect(
      prepareHistorySummary(
        {
          toolName: 'task',
          args: { agent: 'explore', prompt: 'survey' },
          result: { agent: 'explore', content: 'x'.repeat(100), steps: [] },
          success: true,
          originalChars: 10_000,
        },
        config
      )
    ).toBeUndefined();
  });

  it('task is summarized when the user overrides the baseline to auto', () => {
    const config = makeConfig({
      defaultMode: 'full',
      overrides: resolveToolContextOverrides({ task: 'auto' }),
    });
    const summary = prepareHistorySummary(
      {
        toolName: 'task',
        args: { agent: 'explore' },
        result: { agent: 'explore', content: 'x'.repeat(100), steps: [] },
        success: true,
        originalChars: 10_000,
      },
      config
    );
    expect(summary).toContain('[task] ✓ | explore');
  });

  it('appends the reused spill path as a read-back pointer', () => {
    const config = makeConfig({ defaultMode: 'summary' });
    const summary = prepareHistorySummary(
      { ...input, spilledPath: '.CodePapr/tool-output/test.txt' },
      config
    );
    expect(summary).toContain('完整输出: .CodePapr/tool-output/test.txt（可用 read 回读）');
  });
});

function toolMsg(toolCallId: string, content: string, summary?: string): IMessage {
  return {
    id: `tool-${toolCallId}`,
    role: 'tool',
    content,
    timestamp: 1,
    toolResult: { toolCallId, success: true, result: content },
    ...(summary ? { metadata: { [TOOL_SUMMARY_METADATA_KEY]: summary } } : {}),
  };
}

function assistantMsg(id: string, toolCallIds: string[]): IMessage {
  return {
    id: `assistant-${id}`,
    role: 'assistant',
    content: '',
    timestamp: 1,
    toolCalls: toolCallIds.map((tcId) => ({ id: tcId, name: 'read', arguments: {} })),
  };
}

describe('applyHistoryToolSummaries', () => {
  it('keeps the latest tool batch full and summarizes older results', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1', '[read] summary-1'),
      assistantMsg('a2', ['t2']),
      toolMsg('t2', 'full-2', '[read] summary-2'),
    ];
    const result = applyHistoryToolSummaries(messages);
    expect(result[1]!.content).toBe('[read] summary-1');
    expect(result[3]!.content).toBe('full-2');
  });

  it('also replaces toolResult.result for summarized messages', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1', '[read] summary-1'),
      assistantMsg('a2', ['t2']),
      toolMsg('t2', 'full-2'),
    ];
    const result = applyHistoryToolSummaries(messages);
    expect(result[1]!.toolResult?.result).toBe('[read] summary-1');
    expect(result[3]!.toolResult?.result).toBe('full-2');
  });

  it('keeps the latest batch full even after a later user turn', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1', '[read] summary-1'),
      { id: 'u2', role: 'user', content: 'next question', timestamp: 2 },
    ];
    const result = applyHistoryToolSummaries(messages);
    expect(result[1]!.content).toBe('full-1');
  });

  it('does not touch messages without a frozen summary', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1'),
      assistantMsg('a2', ['t2']),
      toolMsg('t2', 'full-2'),
    ];
    const result = applyHistoryToolSummaries(messages);
    expect(result).toBe(messages);
  });

  it('keeps parallel tool calls of the latest round full together', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1', '[read] summary-1'),
      assistantMsg('a2', ['t2', 't3']),
      toolMsg('t2', 'full-2', '[read] summary-2'),
      toolMsg('t3', 'full-3', '[read] summary-3'),
    ];
    const result = applyHistoryToolSummaries(messages);
    expect(result[1]!.content).toBe('[read] summary-1');
    expect(result[3]!.content).toBe('full-2');
    expect(result[4]!.content).toBe('full-3');
  });

  it('is deterministic for identical input (byte-stable requests)', () => {
    const messages: IMessage[] = [
      assistantMsg('a1', ['t1']),
      toolMsg('t1', 'full-1', '[read] summary-1'),
      assistantMsg('a2', ['t2']),
      toolMsg('t2', 'full-2', '[read] summary-2'),
    ];
    const first = JSON.stringify(applyHistoryToolSummaries(messages));
    const second = JSON.stringify(applyHistoryToolSummaries(messages));
    expect(first).toBe(second);
  });
});
