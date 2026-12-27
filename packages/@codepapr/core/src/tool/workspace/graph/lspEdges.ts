import type { LspProjectGraphEnhancer, ProjectGraphFileContent, ProjectGraphNode, ProjectGraphEdge, WorkspaceProjectGraphResult } from './graphTypes';
import { normalizeGraphPath as normalizePath } from './graphUtils';
import { fileNodeId } from './graphNodeId';
import { validateProjectGraph } from './graphValidation';

export async function enrichProjectGraphEdges(
  result: WorkspaceProjectGraphResult,
  enhancer: LspProjectGraphEnhancer,
  fileContents: Record<string, ProjectGraphFileContent>,
  concurrency: number = 3,
  maxSymbols: number = Number.MAX_SAFE_INTEGER,
  maxEdges: number = Number.MAX_SAFE_INTEGER,
): Promise<WorkspaceProjectGraphResult> {
  if (maxSymbols <= 0 || maxEdges <= 0 || enhancer.isCancelled?.()) return result;
  const edges = [...result.edges];
  let remaining = Math.max(1, maxEdges) - edges.filter((e) =>
    e.kind !== 'contains' && e.kind !== 'tested_by' && e.kind !== 'configures').length;
  if (remaining <= 0) return result;
  let limited = false;
  const nodeIds = new Set(result.nodes.map(node => node.id));
  const key = (edge: ProjectGraphEdge) => `${edge.kind}:${edge.from}->${edge.to}`;
  const seenEdges = new Set(edges.map(key));

  const addEdge = (edge: ProjectGraphEdge): boolean => {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || seenEdges.has(key(edge))) {
      return false;
    }
    if (remaining <= 0) {
      limited = true;
      return false;
    }
    remaining--;
    seenEdges.add(key(edge));
    edges.push(edge);
    return true;
  };

  const symbolNodes = result.nodes.filter((n) => n.kind === 'symbol' && n.symbol);
  const symbolsByName = new Map<string, ProjectGraphNode[]>();
  for (const n of symbolNodes) {
    const name = n.symbol!.name;
    const list = symbolsByName.get(name) ?? [];
    list.push(n);
    symbolsByName.set(name, list);
  }
  const contents = new Map(Object.entries(fileContents).map(([path, file]) => [normalizePath(path), file.content]));
  const prioritized = symbolNodes.filter(n => n.symbol!.name.trim() && contents.get(n.path)).sort(
    (a, b) => (b.entryPointScore ?? 0) - (a.entryPointScore ?? 0)
  );
  const toEnhance = prioritized.slice(0, Math.max(0, maxSymbols));

  // 按文件分组后一次性交给 enhancer：同一文件的所有符号共享一次文档
  // open/close 窗口（批量 LSP 命令的调用方），避免逐符号重复开闭文档。
  const groups = new Map<string, Array<{ node: ProjectGraphNode; symbol: NonNullable<ProjectGraphNode['symbol']> }>>();
  for (const node of toEnhance) {
    if (!node.symbol || !node.path) continue;
    const list = groups.get(node.path) ?? [];
    list.push({ node, symbol: node.symbol });
    groups.set(node.path, list);
  }
  const paths = [...groups.keys()];
  let observed = false;
  const batchSize = Number.isFinite(concurrency) ? Math.max(1, Math.trunc(concurrency)) : 3;

  for (let i = 0; i < paths.length; i += batchSize) {
    if (enhancer.isCancelled?.()) break;
    if (remaining <= 0) {
      limited = true;
      break;
    }
    const batch = paths.slice(i, i + batchSize);
    // Fetch concurrently but spend the edge budget in priority order, independent
    // of when the individual language servers reply.
    const observations = await Promise.all(batch.map(async (path) => {
      const content = contents.get(path)!;
      const entries = groups.get(path)!;
      const symbols = entries.map(({ symbol: { name, line, kind, character } }) =>
        ({ name, line, kind, ...(character != null ? { character } : {}) }));
      const [refs, inheritances] = await Promise.allSettled([
        Promise.resolve().then(() => enhancer.enhanceReferences(path, content, symbols)),
        Promise.resolve().then(() => enhancer.enhanceInheritance(path, content, symbols)),
      ]);
      return { path, entries, refs, inheritances };
    }));

    for (const { path, entries, refs, inheritances } of observations) {
      if (refs.status === 'rejected' && inheritances.status === 'rejected') continue;
      observed = true;
      // textDocument/references 是在定义文件 `path` 上查使用点。
      // imports 边必须是使用方 → 定义方，与 AST 导入边同向，否则会和
      // 已有边对打、凭空造出循环依赖。
      for (const ref of refs.status === 'fulfilled' ? refs.value : []) {
        const usageFileId = fileNodeId(normalizePath(ref.filePath));
        const definitionFileId = fileNodeId(path);
        if (usageFileId === definitionFileId) continue;

        addEdge({
          id: `imports:${usageFileId}->${definitionFileId}:lsp`,
          kind: 'imports',
          from: usageFileId,
          to: definitionFileId,
        });
      }

      for (const inh of inheritances.status === 'fulfilled' ? inheritances.value : []) {
        const fromNode = entries.find((e) => e.symbol.name === inh.fromSymbol)?.node;
        if (!fromNode) continue;
        const candidates = symbolsByName.get(inh.toSymbol);
        if (!candidates || candidates.length === 0) continue;
        const toNode = inh.toFilePath
          ? candidates.find(n => n.path === normalizePath(inh.toFilePath!))
          : candidates.find(n => n.path === fromNode.path) ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (!toNode || fromNode.id === toNode.id) continue;

        addEdge({
          id: `${inh.kind}:${fromNode.id}->${toNode.id}:lsp`,
          kind: inh.kind,
          from: fromNode.id,
          to: toNode.id,
        });
      }
    }
  }

  if (!observed) return result;
  const validation = validateProjectGraph(result.nodes, edges);
  return {
    ...result,
    edges,
    truncated: result.truncated || limited,
    summary: {
      ...result.summary,
      truncated: result.summary.truncated || limited,
      orphanNodes: validation.orphanCount,
      validated: validation.valid,
      imports: edges.filter((e) => e.kind === 'imports').length,
      reexports: edges.filter((e) => e.kind === 'reexports').length,
      extends: edges.filter((e) => e.kind === 'extends').length,
      implements: edges.filter((e) => e.kind === 'implements').length,
      calls: edges.filter((e) => e.kind === 'calls').length,
      edges: edges.length,
      lspEnhanced: true,
    },
    quality: result.quality,
  };
}
