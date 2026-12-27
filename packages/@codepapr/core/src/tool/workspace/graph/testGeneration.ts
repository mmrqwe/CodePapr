import type { ProjectGraphSymbolInput, WorkspaceProjectGraphResult } from '../../projectGraph';
import { isTestFile } from './fileTypes';
import { graphOutputLimit } from './graphOutput';
import { capitalize, extractParams, normalizeGraphPath } from './graphUtils';
import { buildNodeMap } from './graphTraversal';

export interface GeneratedTest {
  fileName: string;
  testName: string;
  content: string;
  language: string;
}

export interface TestGenerationResult {
  tests: GeneratedTest[];
  summary: string;
}

export interface SmartTestSkeleton extends GeneratedTest {
  testedSymbol: string;
  calleeSymbols: string[];
  assertionHints: string[];
}

export interface SmartTestGenerationResult {
  tests: SmartTestSkeleton[];
  /** Fraction of eligible symbols with a suggestion, not execution coverage. */
  testCoverage: { covered: number; total: number; percentage: number };
  summary: string;
}

export interface TestGenerationOptions {
  paths?: string[];
  language?: string;
  symbolId?: string;
  symbolName?: string;
  symbolKind?: string;
  exported?: boolean;
  limit?: number;
  /** Optional serialized tool budget. Direct API callers get all matching templates by default. */
  maxChars?: number;
}

function languageOf(path: string) {
  if (/\.d\.[cm]?ts$/i.test(path)) return;
  if (/\.[cm]?tsx?$/i.test(path)) return 'typescript';
  if (/\.[cm]?jsx?$/i.test(path)) return 'javascript';
  if (/\.py$/i.test(path)) return 'python';
  if (/\.go$/i.test(path)) return 'go';
  if (/\.rs$/i.test(path)) return 'rust';
  return undefined;
}

interface Target {
  id: string;
  path: string;
  symbol: ProjectGraphSymbolInput;
  language: string;
  packageName?: string;
}

function* targets(graph: WorkspaceProjectGraphResult, options: TestGenerationOptions = {}): Generator<Target> {
  const paths = options.paths && new Set(options.paths.map(normalizeGraphPath));
  const files = new Map(graph.files.map((f) => [f.path, f]));
  const excluded = new Set<string>();
  for (const node of graph.nodes) {
    if (node.kind === 'file' && (node.fileType === 'test' || isTestFile(node.path))) excluded.add(node.path);
  }
  const requested = options.language?.toLowerCase();
  for (const { id, path, symbol } of graph.nodes) {
    if (!symbol?.exported || symbol.containerName || !/^(function|arrow|fn|def|func)$/i.test(symbol.kind)) continue;
    if (excluded.has(path) || (paths && !paths.has(path)) || options.exported === false) continue;
    if (options.symbolId && id !== options.symbolId) continue;
    if (options.symbolName && symbol.name !== options.symbolName) continue;
    if (options.symbolKind && symbol.kind !== options.symbolKind) continue;
    const language = languageOf(path);
    if (!language || (requested && language !== requested)) continue;
    yield { id, path, symbol, language, packageName: files.get(path)?.packageName };
  }
}

// Suggestions are deliberately disabled until real fixtures and assertions
// are supplied. Signatures alone cannot establish return types or side effects.
function render({ path, symbol, language, packageName }: Target, hints: string[] = []): GeneratedTest {
  const { name, signature } = symbol;
  const params = extractParams(signature).join(', ').replace(/\s+/g, ' ');
  const pending = 'TODO: provide inputs and assert expected behavior';
  const verify = hints.map((hint) => `    ${language === 'python' ? '#' : '//'} ${hint}`);
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dir = path.slice(0, path.length - base.length);
  const stem = base.slice(0, base.lastIndexOf('.'));
  const awaited = symbol.async || /\basync\s+(?:function|def)\b/.test(signature) ? 'await ' : '';
  const template = (fileName: string, testName: string, lines: string[]) => ({
    fileName, testName, language, content: lines.join('\n') + '\n',
  });

  if (language === 'python') {
    const parts = [...dir.split('/').filter(Boolean), stem];
    if (parts.length > 1 && stem === '__init__') parts.pop();
    const module = parts.every((p) => /^[\p{ID_Start}_]\p{ID_Continue}*$/u.test(p)) ? parts.join('.') : stem;
    const target = name === 'pytest' ? 'subject' : name;
    return template(dir + 'test_' + base, 'test_' + name, [
      'import pytest',
      `from ${module} import ${target === name ? name : name + ' as subject'}`,
      '',
      `@pytest.mark.skip(reason="${pending}")`,
      `${awaited ? 'async ' : ''}def test_${name}():`,
      `    # result = ${awaited}${target}(${params})`,
      ...verify,
      `    assert callable(${target})`,
    ]);
  }

  if (language === 'go') {
    const testName = 'Test' + capitalize(name);
    return template(dir + stem + '_test.go', testName, [
      packageName ? 'package ' + packageName : 'package placeholder // TODO: use the source package name',
      '',
      'import "testing"',
      '',
      `func ${testName}(t *testing.T) {`,
      `    t.Skip("${pending}")`,
      `    // ${name}(${params})`,
      ...verify,
      '}',
    ]);
  }

  if (language === 'rust') {
    return template(path, 'test_' + name, [
      '// Append to the source module. Keep the existing code.',
      '#[cfg(test)]',
      '#[test]',
      `#[ignore = "${pending}"]`,
      `fn test_${name}() {`,
      `    // ${name}(${params});`,
      ...verify,
      '    todo!();',
      '}',
    ]);
  }

  const target = ['default', 'describe', 'expect', 'it'].includes(name) ? 'subject' : name;
  const binding = /\bexport\s+default\b/.test(signature)
    ? target : `{ ${target === name ? name : name + ' as subject'} }`;
  const module = language === 'javascript' ? base : base.replace(/\.([cm])ts$/, '.$1js').replace(/\.tsx?$/, '');
  const testFile = dir + stem + '.test' + base.slice(stem.length);
  return template(testFile, 'test ' + name, [
    "import { describe, expect, it } from 'vitest';",
    `import ${binding} from ${JSON.stringify('./' + module)};`,
    '',
    `describe(${JSON.stringify(name)}, () => {`,
    `  it.skip('${pending}', ${awaited ? 'async ' : ''}() => {`,
    `    // const result = ${awaited}${target}(${params});`,
    ...verify,
    `    expect(${target}).toBeTypeOf('function');`,
    '  });',
    '});',
  ]);
}

const guidance = '建议按文件合并片段并补全断言，保留原有代码。';

function summary(count: number, total: number, truncated = count < total) {
  const suffix = truncated ? '（已截断，可按 paths 或 symbolName 缩小范围）' : '';
  return `为 ${count}/${total} 个导出函数生成测试骨架${suffix}。${guidance}`;
}

export function generateTestSkeletons(
  graph: WorkspaceProjectGraphResult,
  options: TestGenerationOptions = {},
): TestGenerationResult {
  const tests: GeneratedTest[] = [];
  let total = 0;
  // Reserve the longest possible summary so the output is still valid JSON
  // after the agent's generic text limiter runs. Never cut a code snippet.
  const upper = graph.nodes.length;
  let remaining = options.maxChars === undefined ? Infinity : graphOutputLimit(options.maxChars)
    - JSON.stringify({ tests: [], summary: summary(upper, upper, true) }).length;
  for (const target of targets(graph, options)) {
    total++;
    if (remaining <= 0 || (options.limit !== undefined && total > options.limit)) continue;
    const test = render(target);
    if (Number.isFinite(remaining)) {
      remaining -= JSON.stringify(test).length + 1;
      if (remaining < 0) continue;
    }
    tests.push(test);
  }
  return { tests, summary: summary(tests.length, total) };
}

export function generateSmartTestSkeletons(graph: WorkspaceProjectGraphResult): SmartTestGenerationResult {
  const nodes = buildNodeMap(graph);
  const calls = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (edge.kind !== 'calls') continue;
    const name = nodes.get(edge.to)?.symbol?.name;
    if (!name) continue;
    const names = calls.get(edge.from) ?? new Set<string>();
    names.add(name);
    calls.set(edge.from, names);
  }

  const tests: SmartTestSkeleton[] = [];
  for (const target of targets(graph)) {
    const calleeSymbols = [...(calls.get(target.id) ?? [])];
    const assertionHints = calleeSymbols.slice(0, 3).map((name) => `Verify ${name} interaction`);
    tests.push({
      ...render(target, assertionHints),
      testedSymbol: target.symbol.name,
      calleeSymbols,
      assertionHints,
    });
  }
  const count = tests.length;
  return {
    tests,
    testCoverage: { covered: count, total: count, percentage: count ? 100 : 0 },
    summary: `为 ${count} 个导出函数生成了智能测试骨架。${guidance}`,
  };
}
