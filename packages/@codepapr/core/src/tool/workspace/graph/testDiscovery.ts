import type { WorkspaceProjectGraphResult } from '../../projectGraph';
import { isTestFile } from './fileTypes';
import { buildNodeMap } from './graphTraversal';

export interface TestDiscoveryResult {
  testFiles: string[];
  testFunctions: Array<{ path: string; name: string; line: number }>;
  mappedSources: Map<string, string[]>;
  summary: string;
}

export function discoverAndMapTests(graph: WorkspaceProjectGraphResult): TestDiscoveryResult {
  const nodes = buildNodeMap(graph);
  const testFiles = new Set<string>();
  const testFunctions: TestDiscoveryResult['testFunctions'] = [];
  for (const node of graph.nodes) {
    // Vitest/Jest files containing only it(...) may not have symbol nodes.
    if (node.kind === 'file' && (node.fileType === 'test' || isTestFile(node.path))) testFiles.add(node.path);
  }
  const functionPattern = /^(it|test|describe|suite)$|^test[A-Z_]|^Spec_|^Test[A-Z_]/;
  for (const { path, symbol } of graph.nodes) {
    if (symbol && testFiles.has(path) && functionPattern.test(symbol.name)) {
      testFunctions.push({ path, name: symbol.name, line: symbol.line });
    }
  }

  const links = new Map<string, Set<string>>();
  const sources = new Set<string>();
  for (const edge of graph.edges) {
    if (!['imports', 'reexports', 'tested_by', 'calls'].includes(edge.kind)) continue;
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to || !testFiles.has(from.path) || testFiles.has(to.path)) continue;
    const paths = links.get(from.path) ?? new Set<string>();
    paths.add(to.path);
    links.set(from.path, paths);
    sources.add(to.path);
  }

  return {
    testFiles: [...testFiles],
    testFunctions,
    mappedSources: new Map([...links].map(([file, paths]) => [file, [...paths]])),
    summary: `${testFiles.size} 个测试文件，${testFunctions.length} 个测试函数，${sources.size} 个被测源文件。`,
  };
}
