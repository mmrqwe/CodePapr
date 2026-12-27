import type { ProjectGraphEdge, ProjectGraphNode, WorkspaceProjectGraphResult } from '@codepapr/core';

export type Layer = 'deps' | 'hierarchy' | 'calls';
export interface Focus { id: string; depth: number }
type Node = ProjectGraphNode;
type Edge = ProjectGraphEdge;
export interface GraphData { nodes: Node[]; edges: Edge[] }

const edgeKinds = new Set<Edge['kind']>([
  'contains', 'imports', 'reexports', 'extends', 'implements', 'calls', 'tested_by', 'configures',
]);

function validNode(n: Node): boolean {
  return !!n && typeof n.id === 'string' && !!n.id && typeof n.path === 'string' && !!n.path &&
    typeof n.label === 'string' && (n.kind === 'file' || n.kind === 'symbol') &&
    [n.fileType, n.language, n.qualifiedName, n.symbol?.signature, n.symbol?.kind].every(
      (value) => value == null || typeof value === 'string',
    ) && (n.symbol?.line == null || Number.isSafeInteger(n.symbol.line));
}

export function parseGraphCache(raw: string | null, cacheKey?: string): WorkspaceProjectGraphResult | null {
  return readGraphSnapshot(raw, cacheKey)?.graph ?? null;
}

export function readGraphSnapshot(raw: string | null, cacheKey?: string): {
  graph: WorkspaceProjectGraphResult; sourceKey?: string;
} | null {
  if (!raw) return null;
  const cached = JSON.parse(raw);
  if (cacheKey != null && cached?.cacheKey !== cacheKey) return null;
  const graph = cached?.projectGraph;
  if (graph == null) return null;
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges) ||
      !graph.summary || typeof graph.summary !== 'object' ||
      !graph.nodes.every(validNode) ||
      !graph.edges.every((e: Edge) => e && typeof e.from === 'string' && typeof e.to === 'string' &&
        edgeKinds.has(e.kind) && typeof e.id === 'string') ||
      (cacheKey != null && !Array.isArray(graph.files))) {
    throw new Error('Invalid project graph cache');
  }
  if (!graph.nodes.length) return null;
  return { graph, sourceKey: typeof cached.sourceKey === 'string' ? cached.sourceKey : undefined };
}

function group(edge: Edge): Layer {
  if (edge.kind === 'calls') return 'calls';
  if (edge.kind === 'extends' || edge.kind === 'implements') return 'hierarchy';
  return 'deps';
}

// The details panel and search use the full index even if the overview needs
// to limit how many elements it draws. Never mutate the cached project graph.
export function indexGraph(data: GraphData) {
  const nodes = new Map(data.nodes.map((node) => [node.id, node]));
  const incoming = new Map<string, Edge[]>();
  const outgoing = new Map<string, Edge[]>();
  const keys = new Set<string>();
  const edges: Edge[] = [];
  function add(index: Map<string, Edge[]>, id: string, edge: Edge) {
    const list = index.get(id);
    if (list) list.push(edge);
    else index.set(id, [edge]);
  }
  for (const edge of data.edges) {
    if (edge.kind === 'contains') continue;
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    if (!from || !to || from.id === to.id) continue;
    const key = [edge.from, edge.to, edge.kind].join('\0');
    if (keys.has(key)) continue;
    keys.add(key);
    edges.push(edge);
    add(outgoing, from.id, edge);
    add(incoming, to.id, edge);
  }
  const degree = (id: string) => (incoming.get(id)?.length ?? 0) + (outgoing.get(id)?.length ?? 0);
  return { nodes, edges, incoming, outgoing, degree };
}

export type GraphIndex = ReturnType<typeof indexGraph>;

export function selectLayers(index: GraphIndex, layers: ReadonlySet<Layer>): GraphData {
  const visible = new Set<string>();
  if (layers.has('deps')) {
    for (const node of index.nodes.values()) if (node.kind === 'file') visible.add(node.id);
  }
  const edges = index.edges.filter((edge) => {
    if (!layers.has(group(edge))) return false;
    if (edge.kind === 'calls' && index.nodes.get(edge.from)?.path === index.nodes.get(edge.to)?.path) return false;
    visible.add(edge.from);
    visible.add(edge.to);
    return true;
  });
  return { nodes: [...visible].map((id) => index.nodes.get(id)!), edges };
}

function neighborhood(edges: Edge[], focus: Focus) {
  const ids = new Set([focus.id]);
  for (let hop = 0; hop < focus.depth; hop++) {
    const current = new Set(ids);
    for (const edge of edges) {
      if (current.has(edge.from)) ids.add(edge.to);
      if (current.has(edge.to)) ids.add(edge.from);
    }
  }
  return ids;
}

export function overview(data: GraphData, index: GraphIndex, focus: Focus | null, maxNodes = 1200, maxEdges = 3000) {
  const ids = focus ? neighborhood(data.edges, focus) : null;
  const nodes = ids ? data.nodes.filter((node) => ids.has(node.id)) : [...data.nodes];
  const score = (node: Node) => index.degree(node.id) + (node.entryPoint ? 4 : 0);
  nodes.sort((a, b) => Number(b.id === focus?.id) - Number(a.id === focus?.id) || score(b) - score(a));
  const shown = nodes.slice(0, maxNodes);
  const shownIds = new Set(shown.map((node) => node.id));
  const edges = data.edges.filter((edge) => shownIds.has(edge.from) && shownIds.has(edge.to));
  if (focus && edges.length > maxEdges) {
    const direct = (e: Edge) => Number(e.from === focus.id || e.to === focus.id);
    edges.sort((a, b) => direct(b) - direct(a));
  }
  return { nodes: shown, edges: edges.slice(0, maxEdges), truncated: shown.length < nodes.length || edges.length > maxEdges };
}

function fuzzyMatch(target: string, query: string): boolean {
  let pos = 0;
  for (const char of query) {
    const found = target.indexOf(char, pos);
    if (found < 0) return false;
    pos = found + char.length;
  }
  return query.length > 1;
}

export function searchNodes(nodes: Node[], query: string) {
  const q = query.trim().toLowerCase().replaceAll('\\', '/');
  if (!q) return [];
  const groups: Node[][] = [[], [], [], []];
  for (const node of nodes) {
    const label = node.label.toLowerCase();
    const path = node.path.toLowerCase().replaceAll('\\', '/');
    const qualified = node.qualifiedName?.toLowerCase();
    if (label === q || qualified === q || (node.kind === 'file' && path === q)) groups[0].push(node);
    else if (label.includes(q) || qualified?.includes(q)) groups[1].push(node);
    else if (path.includes(q)) groups[2].push(node);
    else if (fuzzyMatch(label, q) || fuzzyMatch(path, q) || (qualified && fuzzyMatch(qualified, q))) groups[3].push(node);
  }
  return groups.flat();
}
