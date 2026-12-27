import { describe, expect, it } from 'vitest';
import { estimateTokens } from '@codepapr/common';
import {
  buildWorkspaceProjectGraph, extractStructuralSymbols, projectGraphToolResult, stripGraphNoise,
  type WorkspaceProjectGraphResult,
} from '../src/tool/projectGraph';
import { truncateToolOutput } from '../src/tool/toolOutputTruncation';

function project(count = 150) {
  const sources = Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const preceding = i > 0 ? `import { run${i - 1} } from "./文件${i - 1}";\n` : '';
    const content = preceding + `export function run${i}(){${i > 0 ? 'run' + (i - 1) + '();' : ''}}`;
    return [`源码 🗂/文件${i}.ts`, { content }];
  }));
  return buildWorkspaceProjectGraph({
    root: '项目',
    tree: Object.keys(sources).join('\n'),
    files: Object.entries(sources).map(([path, { content }]) => ({
      path, language: 'typescript', bytes: content.length, symbols: extractStructuralSymbols(path, content),
    })),
    fileContents: sources,
  });
}

function expectConnected(graph: WorkspaceProjectGraphResult) {
  expect(graph.nodes.length).toBeGreaterThan(0);
  expect(graph.edges.length).toBeGreaterThan(0);
  const ids = new Set(graph.nodes.map((n) => n.id));
  const paths = new Set(graph.files.map((f) => f.path));
  for (const node of graph.nodes) expect(paths.has(node.path)).toBe(true);
  for (const edge of graph.edges) {
    expect(ids.has(edge.from)).toBe(true);
    expect(ids.has(edge.to)).toBe(true);
  }
}

describe('graph output', () => {
  it('keeps a connected sample under the public token budget and reports omissions', () => {
    const source = project();
    const slim = stripGraphNoise(source, 1_000);
    expect(slim).toBe(source);
    expect(slim).toMatchObject({ truncated: true, summary: { files: 150, truncated: true } });
    expect(estimateTokens(JSON.stringify(slim))).toBeLessThanOrEqual(1_000);
    expectConnected(slim);
  });

  it('does not pad an empty files array or retain an unbounded directory tree', () => {
    const source = project(0);
    source.tree = '中文🙂\n'.repeat(1000);
    const slim = stripGraphNoise(source, 300);
    expect(slim.files).toEqual([]);
    expect(slim.tree).toContain('中文');
    expect(estimateTokens(JSON.stringify(slim))).toBeLessThanOrEqual(300);
    expect(slim.summary.truncated).toBe(true);
  });

  it('keeps small full tool results identical to the original compact representation', () => {
    const source = project(3);
    const copy = structuredClone(source);
    expect(projectGraphToolResult(source)).toEqual(stripGraphNoise(copy));
    expect(source.edges.every((edge) => !!edge.id)).toBe(true);
  });

  it.each([1_000, 4_000, 60_000])('survives the actual tool pipeline at a %i character limit', async (maxChars) => {
    const source = project();
    const copy = structuredClone(source);
    const display = projectGraphToolResult(source, { maxChars });
    const spillToDisk = async () => { throw new Error('Should not need to spill'); };
    const frozen = await truncateToolOutput(display, 'graph', { interceptChars: maxChars, middleKeepChars: 1_000, spillToDisk });
    expect(frozen.truncated).toBe(false);
    expect(frozen.content.length).toBeLessThanOrEqual(maxChars);
    const result = JSON.parse(frozen.content);
    expect(result).toMatchObject({ truncated: true, summary: { files: 150, truncated: true } });
    expect(result.message).toContain('截断');
    expect(result.tree).not.toMatch(/[\uD800-\uDBFF]…/);
    expectConnected(result);
    expect(source).toEqual(copy);
  });

  it('fits a dense file, an oversize tree and a non-BMP signature without cutting a surrogate pair', () => {
    const source = project(30);
    source.tree = '中文🙂\\\n'.repeat(80_000);
    source.files[0].symbols[0].signature = '🙂'.repeat(350_000);
    const display = projectGraphToolResult(source, { maxChars: 3_000 });
    const json = JSON.stringify(display);
    expect(json.length).toBeLessThanOrEqual(3_000);
    expect(json).not.toMatch(/\\ud[89ab][\da-f]{2}/i);
    expectConnected(display);
  });

  it('uses the same minimum as the settings form and ignores non-finite budgets', () => {
    const source = project(30);
    expect(projectGraphToolResult(source, { maxChars: -1 })).toEqual(projectGraphToolResult(source, { maxChars: 1000 }));
    for (const maxChars of [Infinity, NaN]) {
      expect(projectGraphToolResult(source, { maxChars })).toEqual(projectGraphToolResult(source));
    }
  });

  it('uses a lighter file overview without changing the cached graph', () => {
    const source = project(5);
    const full = projectGraphToolResult(source);
    const overview = projectGraphToolResult(source, { overview: true });
    expect(JSON.stringify(overview).length).toBeLessThan(JSON.stringify(full).length);
    expect(overview.summary.files).toBe(5);
    expect(overview.summary.truncated).toBe(false);
    expect(overview.files[0].symbols[0].name).toMatch(/^run/);
    expect(overview.nodes.every((node) => node.kind === 'file')).toBe(true);
    expectConnected(overview);
    expect(projectGraphToolResult(source)).toEqual(full);
  });

  it('limits a large overview to the recommended preview size', () => {
    const overview = projectGraphToolResult(project(), { overview: true });
    expect(JSON.stringify(overview).length).toBeLessThanOrEqual(20_000);
    expect(overview.truncated).toBe(true);
    expect(overview.message).toContain('截断');
  });

  it('counts escaped root and degraded error information in the output envelope', () => {
    const graph = project(2);
    graph.root = '\t'.repeat(100);
    graph.degraded = true;
    graph.degradedReason = '\u001b'.repeat(100);
    const result = projectGraphToolResult(graph, { maxChars: 1_000 });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(1_000);
    expect(result.degraded).toBe(true);
    expect(result.truncated).toBe(true);
  });
});
