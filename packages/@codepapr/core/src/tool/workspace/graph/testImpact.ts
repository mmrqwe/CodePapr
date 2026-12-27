import type { WorkspaceProjectGraphResult } from '../../projectGraph';
import { buildNodeMap } from './graphTraversal';
import { normalizeGraphPath } from './graphUtils';
import { discoverAndMapTests } from './testDiscovery';

export interface ImpactBasedTestSelectionResult {
  changedFiles: string[];
  affectedTests: string[];
  selectedTests: Array<{ path: string; name: string; line: number }>;
  reasoning: string[];
  summary: string;
}

// Match sibling tests without an import (notably Go) first. A bare basename
// can only identify a separate test directory when the source is unique.
function sourceKey(path: string, test: boolean) {
  const file = path.slice(path.lastIndexOf('/') + 1);
  const dot = file.lastIndexOf('.');
  let stem = dot < 0 ? file : file.slice(0, dot);
  if (test) stem = stem.replace(/^test[._]/i, '').replace(/[._-](test|spec)$/i, '');
  const ext = file.slice(dot + 1).replace(/^[cm]?[jt]sx?$/, 'js');
  return stem + '.' + ext;
}

export function selectTestsByChangeImpact(
  graph: WorkspaceProjectGraphResult,
  changedFiles: string[],
): ImpactBasedTestSelectionResult {
  const { testFiles, testFunctions, mappedSources } = discoverAndMapTests(graph);
  const nodes = buildNodeMap(graph);
  const dependents = new Map<string, Set<string>>();
  for (const edge of graph.edges) {
    if (!['imports', 'reexports', 'calls', 'extends', 'implements', 'tested_by'].includes(edge.kind)) continue;
    const from = nodes.get(edge.from)?.path;
    const to = nodes.get(edge.to)?.path;
    if (!from || !to || from === to) continue;
    const files = dependents.get(to) ?? new Set<string>();
    files.add(from);
    dependents.set(to, files);
  }

  const reasoning: string[] = [];
  const impacted = new Set<string>();
  for (const path of new Set(changedFiles.map(normalizeGraphPath))) {
    const visited = new Set([path]);
    let frontier = [path];
    for (let depth = 0; depth < 6 && frontier.length; depth++) {
      const next: string[] = [];
      for (const file of frontier) {
        for (const other of dependents.get(file) ?? []) {
          if (visited.has(other)) continue;
          visited.add(other);
          next.push(other);
        }
      }
      frontier = next;
    }
    for (const file of visited) impacted.add(file);
    reasoning.push(`${path} 变更影响 ${visited.size - 1} 个下游文件`);
  }

  const tests = new Set(testFiles);
  const unique = new Map<string, string | null>();
  const siblings = new Map<string, string>();
  for (const node of nodes.values()) {
    if (node.kind !== 'file' || tests.has(node.path)) continue;
    const key = sourceKey(node.path, false);
    unique.set(key, unique.has(key) ? null : node.path);
    siblings.set(node.path.slice(0, node.path.lastIndexOf('/') + 1) + key, node.path);
  }
  const affectedTests = testFiles.filter((file) => {
    if (impacted.has(file)) return true;
    const imports = mappedSources.get(file);
    if (imports) return imports.some((path) => impacted.has(path));
    const key = sourceKey(file, true);
    const source = siblings.get(file.slice(0, file.lastIndexOf('/') + 1) + key) ?? unique.get(key);
    return !!source && impacted.has(source);
  });
  const affected = new Set(affectedTests);
  return {
    changedFiles,
    affectedTests,
    selectedTests: testFunctions.filter((test) => affected.has(test.path)),
    reasoning,
    summary: `${changedFiles.length} 个变更文件 → ${impacted.size} 个影响范围 → ${affectedTests.length} 个需运行的测试文件。`,
  };
}
