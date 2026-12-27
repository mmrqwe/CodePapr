import { describe, expect, it } from 'vitest';
import { buildWorkspaceProjectGraph, extractStructuralSymbols } from '../src/tool/projectGraph';
import {
  discoverAndMapTests,
  generateSmartTestSkeletons,
  generateTestSkeletons,
  lookupWorkspaceSymbols,
  selectTestsByChangeImpact,
} from '../src/tool/workspace/graphQuery';

function graphOf(sources: Record<string, string>) {
  return buildWorkspaceProjectGraph({
    root: '.', tree: '',
    files: Object.entries(sources).map(([path, content]) => ({
      path, bytes: content.length, language: '', symbols: extractStructuralSymbols(path, content),
    })),
    fileContents: Object.fromEntries(Object.entries(sources).map(([path, content]) => [path, { content }])),
  });
}

const functions = {
  'lib/a/util.py': 'def work(item): return item',
  'lib/b/util.py': 'def run(number): return number',
  'lib/a/test_util.py': 'def test_work(): pass',
  'src/service.go': '// Package service handles notifications.\npackage service\nfunc Work(v int) int { return v }',
  'src/service_test.go': 'package service\nfunc TestWork(t *testing.T) {}',
  'src/main.ts': 'export default async function boot(v: string) {return v}\nexport function named(){}',
  'src/generated.test.ts': 'export function setup() {}',
  'tests/nested/helper.ts': 'export function fake() {}',
  "src/user's tool.js": 'export function describe(){return 1}',
  'src/api.rs': 'pub fn run(){}',
  'src/lib.cs': 'public class Api {\n public void Begin(){}\n}',
  'src/type.d.ts': 'export declare function declared(): string;',
};

describe.each([
  { name: 'basic', generate: generateTestSkeletons },
  { name: 'smart', generate: generateSmartTestSkeletons },
])('$name templates', ({ generate }) => {
  it('excludes tests, methods, declarations and unsupported languages', () => {
    const graph = graphOf(functions);
    const result = generate(graph);
    expect(result.tests.map((t) => t.fileName).sort()).toEqual([
      'lib/a/test_util.py', 'lib/b/test_util.py', 'src/api.rs', 'src/main.test.ts', 'src/main.test.ts',
      'src/service_test.go', "src/user's tool.test.js",
    ]);
    expect(result.summary).toContain('合并');
    if ('testCoverage' in result) expect(result.testCoverage).toEqual({ covered: 7, total: 7, percentage: 100 });
  });

  it('uses matching imports, handles async functions and preserves JS file extensions', () => {
    const { tests } = generate(graphOf(functions));
    const boot = tests.find((t) => t.testName === 'test boot')!.content;
    expect(boot).toMatch(/import boot from ['"]\.\/main['"]/);
    expect(boot).toContain('await boot(');
    expect(boot).toContain('it.skip');
    expect(tests.find((t) => t.testName === 'test named')!.content).toMatch(/import \{ named \}/);
    const js = tests.find((t) => t.language === 'javascript')!;
    expect(js.fileName).toBe("src/user's tool.test.js");
    expect(js.content).toContain('describe as subject');
    expect(js.content).toContain('"./user\'s tool.js"');
  });

  it('uses real Go packages, separate Python modules and append-only Rust snippets', () => {
    const graph = graphOf(functions);
    expect(graph.files.find((f) => f.path.endsWith('service.go'))?.packageName).toBe('service');
    const { tests } = generate(graph);
    expect(tests.find((t) => t.language === 'go')!.content).toContain('package service\n');
    expect(tests.find((t) => t.testName === 'test_work')!.content).toContain('from lib.a.util import work');
    expect(tests.find((t) => t.fileName === 'lib/b/test_util.py')!.content).toContain('from lib.b.util import run');
    const rust = tests.find((t) => t.language === 'rust')!;
    expect(rust.content).toMatch(/append/i);
    expect(rust.content).not.toMatch(/mod tests|\.is_ok\(\)/);
  });

  it('does not assume main for a legacy graph without Go package metadata', () => {
    const graph = graphOf({ 'pkg/api.go': 'package helper\nfunc Next() {}' });
    delete graph.files[0].packageName;
    const { content } = generate(graph).tests[0];
    expect(content).not.toContain('package main');
    expect(content).toMatch(/TODO.*package/);
  });
});

it('limits the requested subset and surfaces truncation', () => {
  const graph = graphOf(functions);
  const options = { paths: ['.\\src\\main.ts'], limit: 1 };
  const result = generateTestSkeletons(graph, options);
  expect(result.tests.map((t) => t.testName)).toEqual(['test boot']);
  expect(result.summary).toMatch(/1.*2.*截断/);
  const symbolId = graph.nodes.find((node) => node.symbol?.name === 'named')!.id;
  expect(generateTestSkeletons(graph, { ...options, symbolId }).tests[0].testName).toBe('test named');
  expect(generateTestSkeletons(graph, { ...options, symbolName: 'work' }).tests).toEqual([]);
  expect(generateTestSkeletons(graph, { language: 'python' }).tests).toHaveLength(2);
});

it('links real callee names in the smart hints, without reporting execution coverage', () => {
  const graph = graphOf({ 'main.ts': 'export function perform(){ return helper(); }\nfunction helper(){return 1}' });
  const result = generateSmartTestSkeletons(graph);
  expect(result.tests[0].calleeSymbols).toEqual(['helper']);
  expect(result.tests[0].content).toContain('Verify helper');
  expect(result.summary).not.toContain('覆盖率');
});

describe('discover and select affected tests', () => {
  const sources = {
    'src/lib.ts': 'export function run() {}',
    'src/wrapper.ts': 'export {run} from "./lib";',
    'tests/nested/unit.ts': 'import {run} from "../../src/lib"; it("works", () => run());',
    'src/second.spec.ts': 'import {run} from "./lib";\nfunction testRun(){ run(); }',
    'src/third.test.cts': 'import {run} from "./wrapper"; it("runs", () => run());',
    'other/lib.ts': 'export function run(){}',
    'other/lib.test.ts': 'import {run} from "./lib";\nfunction testAlso(){ run(); }',
  };

  it('respects workspace-relative boundaries, including Windows separators and dotted paths', () => {
    const graph = graphOf({
      'src/part.ts': 'export function work() {}',
      'nested/src/part.ts': 'export function work() {}',
      'src-old/part.ts': 'export function work() {}',
      'src/part.tsx': 'export function work() {}',
    });
    const paths = (relativePath: string) => lookupWorkspaceSymbols(graph, { relativePath }).matches.map((m) => m.path);
    expect(paths('src')).toEqual(['src/part.ts', 'src/part.tsx']);
    expect(paths('src/')).toEqual(['src/part.ts', 'src/part.tsx']);
    expect(paths('.\\src\\part.ts')).toEqual(['src/part.ts']);
    expect(paths('.')).toHaveLength(4);
  });

  it('discovers tests without any symbol nodes and indexes multiple imports per source', () => {
    const graph = graphOf(sources);
    const { testFiles, mappedSources } = discoverAndMapTests(graph);
    expect(testFiles.sort()).toEqual(['other/lib.test.ts', 'src/second.spec.ts', 'src/third.test.cts', 'tests/nested/unit.ts']);
    expect(mappedSources.get('tests/nested/unit.ts')).toEqual(['src/lib.ts']);
    expect(mappedSources.get('src/second.spec.ts')).toEqual(['src/lib.ts']);
  });

  it('selects every affected suite through re-exports and keeps disjoint equal basenames apart', () => {
    const graph = graphOf(sources);
    const result = selectTestsByChangeImpact(graph, ['.\\src\\lib.ts']);
    expect(result.affectedTests.sort()).toEqual(['src/second.spec.ts', 'src/third.test.cts', 'tests/nested/unit.ts']);
    expect(result.selectedTests.map((t) => t.name)).toEqual(['testRun']);
    expect(selectTestsByChangeImpact(graph, ['other/lib.test.ts']).affectedTests).toEqual(['other/lib.test.ts']);
  });

  it('matches Python test prefixes and Go siblings even without explicit imports', () => {
    const graph = graphOf({
      'a/lib.py': 'def run(): pass',
      'a/test_lib.py': 'def test_run(): pass',
      'b/lib.py': 'def run(): pass',
      'b/test_lib.py': 'def test_other(): pass',
      'a/server.go': 'package app\nfunc Serve() {}',
      'a/server_test.go': 'package app\nfunc TestServe() {}',
    });
    const result = selectTestsByChangeImpact(graph, ['a/lib.py', 'a/server.go']);
    expect(result.affectedTests.sort()).toEqual(['a/server_test.go', 'a/test_lib.py']);
  });
});
