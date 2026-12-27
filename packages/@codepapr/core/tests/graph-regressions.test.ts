import { describe, expect, it } from 'vitest';
import {
  analyzeWorkspaceChangeImpact, applyIncrementalUpdate, buildWorkspaceDependencySubgraph,
  applyRenameEditsToContent, computeRenameEditsForContent, identifierAtPosition, planProjectGraphRename,
  buildWorkspaceProjectGraph, computeIncrementalUpdate, detectCircularDependencies,
  enrichProjectGraphEdges, extractStructuralSymbols, findWorkspaceSymbolImplementations, type WorkspaceProjectGraphResult,
  planExtractMethod, planInlineVariable, planMoveSymbol, suggestRefactorings,
} from '../src';

function project(sources: Record<string, string>) {
  const fileContents = Object.fromEntries(Object.entries(sources).map(([path, content]) =>
    [path, { content, bytes: content.length }]));
  const files = Object.entries(sources).map(([path, content]) => ({
    path, language: '', bytes: content.length, symbols: extractStructuralSymbols(path, content),
  }));
  const graph = buildWorkspaceProjectGraph({ root: '.', tree: Object.keys(sources).join('\n'), files, fileContents });
  expect(graph.degraded).not.toBe(true);
  return { graph, fileContents };
}

function symbol(graph: WorkspaceProjectGraphResult, path: string, name: string) {
  const found = graph.nodes.find(n => n.path === path && n.symbol?.name === name);
  if (!found) throw new Error(`Missing ${path}.${name}`);
  return found.id;
}

function targets(graph: WorkspaceProjectGraphResult, path: string, name: string) {
  const caller = symbol(graph, path, name);
  return graph.edges.filter(edge => edge.kind === 'calls' && edge.from === caller).map(edge => edge.to);
}

describe('module and call resolution', () => {
  it('resolves emitted JavaScript module paths back to TypeScript sources and prefers an exact file', () => {
    const { graph } = project({
      'mod/core.ts': 'export function run() {}',
      'mod/exact.ts': 'export function start() {}',
      'mod/exact.js': 'export function start() {}',
      'index.ts': 'export { run } from "./mod/core.js";',
      'consumer/use.ts': 'import { run } from "..";\nimport { start } from "../mod/exact.js";\nexport function use() { run(); start(); }',
    });
    expect(targets(graph, 'consumer/use.ts', 'use')).toEqual([
      symbol(graph, 'mod/core.ts', 'run'), symbol(graph, 'mod/exact.js', 'start'),
    ]);
  });

  it('keeps Unicode and dollar identifiers and excludes commented or quoted definitions', () => {
    const { graph } = project({
      '中文/工具.ts': ['/*', 'export function ghost() {}', '*/', 'export function 执行() {', '  return 1;', '}'].join('\n'),
      'entry.ts': 'import { 执行 as $run } from "./中文/工具";\nexport function $main() { $run(); }',
    });
    expect(graph.nodes.some(node => node.symbol?.name === 'ghost')).toBe(false);
    expect(graph.nodes.find(node => node.symbol?.name === '执行')?.symbol?.kind).toBe('function');
    expect(targets(graph, 'entry.ts', '$main')).toEqual([symbol(graph, '中文/工具.ts', '执行')]);
  });

  it('follows alias chains through named exports, even with Windows separators and a same-name module', () => {
    const { graph } = project({
      '.\\包 甲\\工具.ts': 'export function helper() { return 1; }',
      '其他/工具.ts': 'export function helper() { return 2; }',
      '包 甲/入口.ts': 'export * from "../其他/工具";\nexport { helper } from "./工具";',
      '消费者/main.ts': 'import { helper as runTask } from "../包 甲/入口";\nexport function main() { runTask(); }',
    });
    const id = symbol(graph, '包 甲/工具.ts', 'helper');
    expect(targets(graph, '消费者/main.ts', 'main')).toEqual([id]);
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'imports', from: 'file:消费者/main.ts', to: id }));
  });

  it('does not invent imports from commented code after an unrelated export or calls across ambiguous star exports', () => {
    const { graph } = project({
      'one.ts': 'export function run() {}',
      'two.ts': 'export function run() {}',
      'barrel.ts': 'export * from "./one";\nexport * from "./two";',
      'main.ts': 'export const value = 1;\n/*\nimport { run } from "./one";\n*/\nimport { run } from "./barrel";\nexport function main() {run();}',
    });
    expect(graph.edges.filter(edge => edge.from === 'file:main.ts' && edge.kind !== 'contains').map(e => e.to))
      .toEqual(['file:barrel.ts']);
    expect(targets(graph, 'main.ts', 'main')).toEqual([]);
  });

  it('keeps arrow expression calls local and ignores delimiters in comments and strings', () => {
    const { graph } = project({
      'a.ts': [
        'export function help() {}', 'export function other() {}',
        'export const fast = () => help();',
        'export function slow() {', '  const s = "}"; // }', '  other();', '}',
      ].join('\r\n'),
    });
    expect(targets(graph, 'a.ts', 'fast')).toEqual([symbol(graph, 'a.ts', 'help')]);
    expect(targets(graph, 'a.ts', 'slow')).toEqual([symbol(graph, 'a.ts', 'other')]);
  });

  it('resolves Python namespace packages and local aliases without an __init__.py', () => {
    const { graph } = project({
      'tools/other.py': 'def run():\n    pass',
      'pkg/utils.py': 'def run():\n    pass',
      'pkg/main.py': 'from . import utils as t\nfrom .utils import run as start\ndef invoke():\n    return t.run()\ndef direct():\n    start()',
    });
    const id = symbol(graph, 'pkg/utils.py', 'run');
    expect(targets(graph, 'pkg/main.py', 'invoke')).toEqual([id]);
    expect(targets(graph, 'pkg/main.py', 'direct')).toEqual([id]);
    expect(graph.quality?.importResolutionRate).toBe(1);
  });

  it('resolves Rust module declarations and grouped or aliased use paths within the right crate', () => {
    const path = 'crates/二 号/src/lib.rs';
    const module = 'crates/二 号/src/api.rs';
    const { graph } = project({
      'crates/一号/src/api.rs': 'pub fn run() {}',
      [module]: 'pub fn run() {}\npub fn stop() {}',
      [path]: 'mod api;\nuse crate::api::{run as launch, stop};\npub fn start() {launch(); stop();}',
      'crates/二 号/src/view.rs': 'use super::api::run as run_it;\npub fn open() {run_it();}',
    });
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'imports', from: 'file:' + path, to: 'file:' + module }));
    expect(targets(graph, path, 'start')).toEqual([symbol(graph, module, 'run'), symbol(graph, module, 'stop')]);
    expect(targets(graph, 'crates/二 号/src/view.rs', 'open')).toEqual([symbol(graph, module, 'run')]);
  });

  it('honors explicit namespaces and imported class aliases over same-name local declarations', () => {
    const { graph } = project({
      'a.ts': 'export class Base {}\nexport class Service {\n  static run() {}\n}',
      'b.ts': 'export class Base {}\nexport class Service {\n  static run() {}\n}',
      'main.ts': [
        'import * as ns from "./b";', 'import { Service as Api } from "./b";',
        'export class Base {}', 'export class Child extends ns.Base {}', 'export function main() { Api.run(); }',
      ].join('\n'),
    });
    expect(graph.edges.filter(e => e.kind === 'extends').map(e => e.to)).toEqual([symbol(graph, 'b.ts', 'Base')]);
    expect(targets(graph, 'main.ts', 'main')).toEqual([symbol(graph, 'b.ts', 'run')]);
  });

  it('merges LSP paths without duplicating AST edges, inventing targets or keeping the old orphan count', async () => {
    const { graph, fileContents } = project({
      'src/a.ts': 'export class Base {}',
      'src/b.ts': 'export class Base {}',
      'src/child.ts': 'import { Base } from "./b";\nexport class Child {}',
      'src/reader.ts': 'export function read() {}',
    });
    const enriched = await enrichProjectGraphEdges(graph, {
      async enhanceReferences(path) {
        return path === 'src/b.ts' ? ['src/child.ts', 'src\\reader.ts', 'unknown.ts'].map(filePath =>
          ({ filePath, line: 1, character: 1 })) : [];
      },
      async enhanceInheritance() {
        return [
          { fromSymbol: 'Child', toSymbol: 'Base', kind: 'extends', toFilePath: 'src\\b.ts' },
          { fromSymbol: 'Child', toSymbol: 'Base', kind: 'implements', toFilePath: 'removed.ts' },
        ];
      },
    }, fileContents);
    expect(enriched.edges.filter(edge => edge.kind === 'imports' && edge.to === 'file:src/b.ts').map(e => e.from))
      .toEqual(['file:src/child.ts', 'file:src/reader.ts']);
    expect(enriched.edges.filter(e => e.kind === 'extends').map(e => e.to)).toEqual([symbol(graph, 'src/b.ts', 'Base')]);
    expect(enriched.edges.some(e => e.kind === 'implements')).toBe(false);
    expect(enriched.summary.orphanNodes).toBe(graph.summary.orphanNodes - 1);
  });

  it.each([Number.NaN, 0, -1])('uses a valid LSP batch size for input %s', async concurrency => {
    const { graph, fileContents } = project({ 'a.ts': 'export class A {}' });
    let calls = 0;
    await enrichProjectGraphEdges(graph, {
      async enhanceReferences() { calls++; return []; },
      async enhanceInheritance() { return []; },
    }, fileContents, concurrency);
    expect(calls).toBe(1);
  });
});

describe('dependency queries and incremental updates', () => {
  it('reports directed cycles in import order', () => {
    const { graph } = project({
      'a.ts': "import './b';", 'b.ts': "export * from './c';", 'c.ts': "import './a';",
    });
    const { cycles } = detectCircularDependencies(graph);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].cycle).toEqual(['file:a.ts', 'file:b.ts', 'file:c.ts', 'file:a.ts']);
  });

  it('bounds seed nodes, skips dangling edges and does not truncate the final edge twice', () => {
    const { graph } = project({ 'src/图 A.ts': 'export function run() {}' });
    const relativePath = 'src/图 A.ts';
    const tiny = buildWorkspaceDependencySubgraph(graph, { relativePath, maxNodes: 1 });
    expect(tiny.nodes).toHaveLength(1);
    expect(tiny.seedNodeIds).toEqual(['file:src/图 A.ts']);
    expect(tiny.truncated).toBe(true);
    graph.edges.unshift({ kind: 'imports', id: 'dangling', from: 'file:src/图 A.ts', to: 'file:missing' });
    const complete = buildWorkspaceDependencySubgraph(graph, { relativePath: '.\\src\\图 A.ts', maxEdges: 1 });
    expect(complete.available).toBe(true);
    expect(complete.edges.map(edge => edge.kind)).toEqual(['contains']);
    expect(complete.truncated).toBe(false);
  });

  it('finds the right implementation without merging unrelated same-name targets', () => {
    const { graph } = project({
      'a/base.ts': 'export interface Base {}',
      'b/base.ts': 'export interface Base {}',
      'a/impl.ts': "import { Base } from './base';\nexport class First implements Base {}",
      'b/impl.ts': "import { Base } from './base';\nexport class Second implements Base {}",
    });
    const ambiguous = findWorkspaceSymbolImplementations(graph, { symbolName: 'Base' });
    expect(ambiguous.available).toBe(false);
    const scoped = findWorkspaceSymbolImplementations(graph, { symbolName: 'Base', relativePath: 'b/base.ts' });
    expect(scoped.implementations.map(s => s.name)).toEqual(['Second']);
    const impact = analyzeWorkspaceChangeImpact(graph, { symbolId: symbol(graph, 'a/base.ts', 'Base') });
    expect(impact.impactedFiles).toContain('a/impl.ts');
    expect(impact.impactedFiles).not.toContain('b/impl.ts');
  });

  it('updates the first use location while preserving the call identity', () => {
    const source = (space: string) => project({
      'a.ts': 'function job() {}\nfunction main() {\n' + space + 'job(); job()\n}',
    }).graph;
    const before = source('  ');
    const after = source('\n    ');
    const previous = before.edges.find(edge => edge.kind === 'calls')!;
    const current = after.edges.find(edge => edge.kind === 'calls')!;
    expect(previous).toMatchObject({ line: 3, character: 2 });
    expect(current).toMatchObject({ id: previous.id, line: 4, character: 4 });
    const update = computeIncrementalUpdate(before, after);
    expect(applyIncrementalUpdate(before, update).edges).toEqual(after.edges);
  });

  it('updates a renamed tree, replaces edge metadata, and clears stale quality and degradation flags', () => {
    const { graph: before } = project({ 'a.ts': "import './b';", 'b.ts': '', 'stale.ts': '' });
    const { graph: after } = project({ 'a.ts': "import './b';", 'b.ts': '', 'fresh.ts': '' });
    before.degraded = true;
    before.degradedReason = 'old fallback';
    delete after.quality;
    after.edges[0] = { ...after.edges[0], label: 'corrected' };
    const update = JSON.parse(JSON.stringify(computeIncrementalUpdate(before, after)));
    const result = applyIncrementalUpdate(before, update);
    expect(result.tree).toBe(after.tree);
    expect(result.quality).toBeUndefined();
    expect(result.degraded).toBeUndefined();
    expect(result.degradedReason).toBeUndefined();
    expect(result.edges).toEqual(after.edges);
    expect(buildWorkspaceDependencySubgraph(result, { relativePath: 'stale.ts' }).available).toBe(false);
    expect(buildWorkspaceDependencySubgraph(result, { relativePath: 'fresh.ts' }).available).toBe(true);
  });
});

describe('rename fallback', () => {
  it('follows re-exports and real symbol imports without choosing every importer of the source file', () => {
    const { graph } = project({
      '包 甲/source.ts': 'export function helper() {}\nexport function other() {}',
      '包 甲/index.ts': 'export { helper } from "./source";',
      'reader.ts': 'import { helper } from "./包 甲";\nexport const use = helper;',
      'unrelated.ts': 'import { other } from "./包 甲/source";\nfunction helper() {other();}',
    });
    const plan = planProjectGraphRename({ graph, relativePath: '包 甲/source.ts', line: 1, character: 17, newName: 'run' });
    expect(plan.targetFiles.sort()).toEqual(['reader.ts', '包 甲/index.ts', '包 甲/source.ts']);
  });

  it('skips inline comments, multiline literals and identifier substrings while preserving CRLF', () => {
    const source = [
      'helper(); // helper', '/* helper', 'helper */ helper();', 'const s = `sample',
      'helper`;', '前helper helper后 helper $helper helper$',
    ].join('\r\n');
    const edits = computeRenameEditsForContent(source, 'helper', '工具');
    expect(edits.map(edit => edit.line)).toEqual([1, 3, 6]);
    expect(applyRenameEditsToContent(source, edits)).toEqual([
      '工具(); // helper', '/* helper', 'helper */ 工具();', 'const s = `sample',
      'helper`;', '前helper helper后 工具 $helper helper$',
    ].join('\r\n'));
    expect(identifierAtPosition('const 工具 = 1', 1, 7)).toBe('工具');
    expect(identifierAtPosition('// helper', 1, 5)).toBeNull();
    expect(identifierAtPosition('helper', 1, 999)).toBeNull();
  });

  it('shares the graph scanner for template expressions, regexes and raw literals', () => {
    for (const [path, source, expected] of [
      ['a.ts', 'const p = /job()|[}]/g; const t = `job ${job()}`', 'const p = /job()|[}]/g; const t = `job ${run()}`'],
      ['a.rs', 'let s = r#"job "job" "#; job();', 'let s = r#"job "job" "#; run();'],
      ['a.cpp', 'auto s = R"x(job "job")x"; job();', 'auto s = R"x(job "job")x"; run();'],
      ['a.rb', '=begin\njob()\n=end\njob()', '=begin\njob()\n=end\nrun()'],
    ]) {
      const edits = computeRenameEditsForContent(source, 'job', 'run', path);
      expect(applyRenameEditsToContent(source, edits)).toBe(expected);
      expect(identifierAtPosition(source, 1, Math.max(1, source.split('\n')[0].indexOf('job') + 1), path)).toBeNull();
    }
  });

  it('keeps Python floor division and excludes Python comments and triple-quoted text', () => {
    const source = 'out = num // size # size\ns = """\nsize\n"""';
    const edits = computeRenameEditsForContent(source, 'size', 'chunk', 'data.py');
    expect(applyRenameEditsToContent(source, edits)).toEqual('out = num // chunk # size\ns = """\nsize\n"""');
  });

  it('cannot cross line boundaries or apply a duplicate edit twice', () => {
    const edit = { line: 2, startColumn: 0, endColumn: 3, replacement: 'name' };
    expect(applyRenameEditsToContent('a\r\nfoo\n', [edit, { ...edit, line: 1, endColumn: 5 }, edit]))
      .toBe('a\r\nname\n');
  });
});

describe('refactor plans', () => {
  it('uses indentation for long Python methods and stops before the next definition', () => {
    const code = ['def compute(x, y):', ...Array(13).fill('    x += y'), '    return x', '', 'def unrelated():', '    pass'];
    const { graph, fileContents } = project({ '算法.py': code.join('\n') });
    expect(planExtractMethod(symbol(graph, '算法.py', 'compute'), graph, fileContents))
      .toMatchObject({ startLine: 1, endLine: 15, parameters: ['x', 'y'] });
  });

  function moveFixture() {
    const path = 'src/包 甲/types.ts';
    const { graph, fileContents } = project({
      [path]: [
        'import { Base as Core } from "../base";',
        'import { Unused } from "../other";',
        '/** Description */', 'export class Model extends Core {', '  text = "}"; // }',
        '  read() { return this.text; }', '}', 'export class Later {}',
      ].join('\r\n'),
      'src/base.ts': 'export class Base {}',
      'src/other.ts': 'export class Unused {}',
      'src/包 甲/local.ts': "import { Model } from './types';",
      'app/main.ts': "import { Model } from '../src/包 甲/types';",
    });
    return { graph, fileContents, path, id: symbol(graph, path, 'Model') };
  }

  it('preserves imports and line endings and computes each destination import relative to the importer', () => {
    const { graph, fileContents, id } = moveFixture();
    const plan = planMoveSymbol(id, graph, fileContents);
    expect(plan?.sourceDeletion).toEqual({ startLine: 3, endLine: 7 });
    expect(plan?.newFileContent).toContain('import { Base as Core } from "../base";');
    expect(plan?.newFileContent).toContain('read() { return this.text; }\r\n}');
    expect(plan?.newFileContent).not.toMatch(/Unused|Later|import \* from/);
    expect(plan?.importAdditions).toEqual(expect.arrayContaining([
      { filePath: 'app/main.ts', importStatement: "import { Model } from '../src/包 甲/model';" },
      { filePath: 'src/包 甲/local.ts', importStatement: "import { Model } from './model';" },
    ]));
  });

  it('rejects missing, stale, incomplete and colliding move targets', () => {
    const { graph, fileContents, path, id } = moveFixture();
    expect(planMoveSymbol(id, graph, {})).toBeNull();
    const source = fileContents[path].content;
    fileContents[path].content = source.replace('class Model', 'class Other');
    expect(planMoveSymbol(id, graph, fileContents)).toBeNull();
    fileContents[path].content = source.split('read()')[0];
    expect(planMoveSymbol(id, graph, fileContents)).toBeNull();
    fileContents[path].content = source;
    fileContents['src/包 甲/model.ts'] = { content: 'existing', bytes: 8 };
    expect(planMoveSymbol(id, graph, fileContents)).toBeNull();
    expect(suggestRefactorings(graph, fileContents).moves.some(move => move.symbolId === id)).toBe(false);
  });

  it('finds usages in a single-symbol file and excludes strings, object members, comments and unrelated files', () => {
    const name = 'LIMIT';
    const path = 'limits.ts';
    const content = 'const LIMIT: number = 42; // max\nuse(LIMIT, "LIMIT", obj.LIMIT); // LIMIT';
    const { graph, fileContents } = project({ [path]: content, 'other.ts': 'function other() { return LIMIT; }' });
    const id = 'symbol:limits.ts:LIMIT';
    graph.nodes.push({ kind: 'symbol', id, label: name, path,
      symbol: { name, kind: 'constant', signature: 'const LIMIT: number', line: 1, exported: false } });
    const plan = planInlineVariable(id, graph, fileContents);
    expect(plan?.definitionValue).toBe('42');
    expect(plan?.usageSites).toEqual([{ path, line: 2, column: 5 }]);
    fileContents[path].content = content.replace('const LIMIT', 'const SOMETHING');
    expect(planInlineVariable(id, graph, fileContents)).toBeNull();
  });
});

describe('project graph relationship limits', () => {
  it('keeps structural edges and applies the remaining semantic budget during LSP enrichment', async () => {
    const { graph, fileContents } = project({
      'a.ts': 'export function alpha() {}',
      'b.ts': 'export function beta() {}',
      'c.ts': 'export function gamma() {}',
    });
    const enhanced = await enrichProjectGraphEdges(graph, {
      enhanceReferences: async (path) => path === 'a.ts' ? [
        { filePath: 'b.ts', line: 1, character: 1 },
        { filePath: 'c.ts', line: 1, character: 1 },
      ] : [],
      enhanceInheritance: async () => [],
    }, fileContents, 3, 80, 1);
    expect(enhanced.summary.imports).toBe(1);
    expect(enhanced.edges.filter((edge) => edge.kind === 'contains')).toHaveLength(3);
    expect(enhanced.summary.truncated).toBe(true);
    expect(enhanced.truncated).toBe(true);
    expect(graph.summary.imports).toBe(0);
  });

  it('reports partially built graphs when the source import limit stops traversal', () => {
    const { graph, fileContents } = project({
      'main.ts': "import { run } from './utils';\nexport function start() { run(); }",
      'utils.ts': 'export function run() {}',
    });
    const capped = buildWorkspaceProjectGraph({ root: '.', tree: '', files: graph.files, fileContents, maxEdges: 1 });
    expect(capped.summary.imports).toBe(1);
    expect(capped.summary.truncated).toBe(true);
    expect(capped.truncated).toBe(true);
  });
});
