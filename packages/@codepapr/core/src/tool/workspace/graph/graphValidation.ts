import type { ProjectGraphNode, ProjectGraphEdge, ProjectGraphQualityMetrics } from './graphTypes';
import type { FileModuleContext } from './moduleContext';

interface ProjectGraphValidationResult {
  valid: boolean;
  orphanCount: number;
  danglingEdgeCount: number;
  duplicateEdgeCount: number;
  issues: string[];
}

export function validateProjectGraph(
  nodes: ProjectGraphNode[],
  edges: ProjectGraphEdge[],
): ProjectGraphValidationResult {
  const issues: string[] = [];
  const nodeIds = new Set(nodes.map((n) => n.id));
  let danglingEdgeCount = 0;
  let duplicateEdgeCount = 0;

  const edgeKeySet = new Set<string>();
  for (const edge of edges) {
    const key = `${edge.kind}:${edge.from}->${edge.to}`;
    if (edgeKeySet.has(key)) {
      duplicateEdgeCount++;
      issues.push(`Duplicate edge: ${key}`);
      continue;
    }
    edgeKeySet.add(key);

    if (!nodeIds.has(edge.from)) {
      danglingEdgeCount++;
      issues.push(`Dangling edge source: ${edge.kind} ${edge.from} -> ${edge.to}`);
    }
    if (!nodeIds.has(edge.to)) {
      danglingEdgeCount++;
      issues.push(`Dangling edge target: ${edge.kind} ${edge.from} -> ${edge.to}`);
    }
  }

  const connectedNodes = new Set<string>();
  for (const edge of edges) {
    if (edge.kind === 'contains') continue;
    connectedNodes.add(edge.from);
    connectedNodes.add(edge.to);
  }

  let orphanCount = 0;
  for (const node of nodes) {
    if (node.kind === 'file' && !connectedNodes.has(node.id)) {
      orphanCount++;
    }
  }

  const valid = danglingEdgeCount === 0;

  return { valid, orphanCount, danglingEdgeCount, duplicateEdgeCount, issues };
}

export function computeQualityMetrics(
  nodes: ProjectGraphNode[],
  edges: ProjectGraphEdge[],
  lspSymbols: number,
  moduleContexts: Map<string, FileModuleContext>,
): ProjectGraphQualityMetrics {
  const nodeById = new Map(nodes.map((n) => [n.id, n] as const));
  const symbolNodes = nodes.filter((n) => n.kind === 'symbol');
  const totalSymbols = symbolNodes.length;
  const lspCoverage = totalSymbols > 0 ? lspSymbols / totalSymbols : 0;

  const astSymbols = symbolNodes.filter((n) => n.symbolSource === 'ast').length;
  const astCoverage = totalSymbols > 0 ? (lspSymbols + astSymbols) / totalSymbols : 0;

  const callEdges = edges.filter((e) => e.kind === 'calls');
  const totalCallEdges = callEdges.length;
  const callsWithReceiver = callEdges.filter((e) => e.label?.includes('.') || e.label?.includes('::')).length;
  const callsToExportedTargets = callEdges.filter((e) => {
    const targetNode = nodeById.get(e.to);
    return targetNode?.symbol?.exported ?? false;
  }).length;
  const callGraphPrecision = totalCallEdges > 0
    ? (callsWithReceiver + callsToExportedTargets) / (2 * Math.max(1, totalCallEdges))
    : 0;

  let resolvedImports = 0;
  let totalImports = 0;
  for (const ctx of moduleContexts.values()) {
    // Count resolved declarations before deduplication, including re-exports.
    resolvedImports += ctx.references.length;
    totalImports += ctx.references.length + (ctx.unresolvedLocalImports ?? 0);
  }
  const importResolutionRate = totalImports > 0 ? resolvedImports / totalImports : 0;

  return {
    lspCoverage: Math.round(lspCoverage * 1000) / 1000,
    astCoverage: Math.round(astCoverage * 1000) / 1000,
    callGraphPrecision: Math.round(callGraphPrecision * 1000) / 1000,
    importResolutionRate: Math.round(importResolutionRate * 1000) / 1000,
  };
}
