import { estimateTokens, getByteLength } from '@codepapr/common';
import { DEFAULT_INTERCEPT_CHARS, DEFAULT_MIDDLE_KEEP_CHARS } from '../../toolOutputTruncation';
import type { ProjectGraphNode, WorkspaceProjectGraphResult } from '../../projectGraph';
import { buildNodeMap } from './graphTraversal';

const DEFAULT_STRIP_MAX_TOKENS = 200_000;

function graphJsonTokens(graph: WorkspaceProjectGraphResult): number {
  return estimateTokens(JSON.stringify(graph));
}

function keepFirstSignatureLine(graph: WorkspaceProjectGraphResult): void {
  for (const file of graph.files) {
    for (const sym of file.symbols) {
      if (sym.signature) {
        const nl = sym.signature.indexOf('\n');
        sym.signature = nl > 0 ? sym.signature.slice(0, nl) : sym.signature;
      }
    }
  }
  for (const node of graph.nodes) {
    if (node.symbol?.signature) {
      const nl = node.symbol.signature.indexOf('\n');
      node.symbol.signature = nl > 0 ? node.symbol.signature.slice(0, nl) : node.symbol.signature;
    }
  }
}

/** Type-safe field deletion: `Partial<T>` makes every property optional so the
 *  `delete` operator type-checks even on required fields. Runtime behaviour is
 *  identical to a bare `delete obj[key]`. */
function deleteField<T>(obj: T, key: keyof T): void {
  delete (obj as Partial<T>)[key];
}

function stripCoreNoise(graph: WorkspaceProjectGraphResult): void {
  for (const edge of graph.edges) {
    deleteField(edge, 'id');
  }
  graph.edges = graph.edges.filter((e) => e.kind !== 'contains');

  delete graph.quality;

  for (const file of graph.files) {
    deleteField(file, 'bytes');
    deleteField(file, 'symbolSource');
    deleteField(file, 'entryPointScore');
    deleteField(file, 'stubs');
  }

  for (const node of graph.nodes) {
    deleteField(node, 'bytes');
    deleteField(node, 'symbolSource');
  }

  if (!graph.truncated) deleteField(graph, 'truncated');
  if (!graph.degraded) {
    deleteField(graph, 'degraded');
    deleteField(graph, 'degradedReason');
  }
}

export function stripGraphNoise(
  graph: WorkspaceProjectGraphResult,
  maxTokens: number = DEFAULT_STRIP_MAX_TOKENS
): WorkspaceProjectGraphResult {
  stripCoreNoise(graph);
  keepFirstSignatureLine(graph);

  if (graphJsonTokens(graph) <= maxTokens) return graph;

  for (const file of graph.files) {
    for (const sym of file.symbols) {
      deleteField(sym, 'signature');
    }
  }
  for (const node of graph.nodes) {
    if (node.symbol) {
      deleteField(node.symbol, 'signature');
    }
  }
  graph.truncated = true;
  graph.summary.truncated = true;
  if (graphJsonTokens(graph) <= maxTokens) return graph;

  // Keep the original in-place API. The public token estimate uses bytes / 4.
  return Object.assign(graph, preview(graph, maxTokens * 4, false, getByteLength));
}

function excerpt(value: string, max: number) {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

type DisplayGraph = WorkspaceProjectGraphResult & { message?: string };

// Match the desktop settings form's minimum and treat an absent or
// non-finite value as the standard tool-output intercept.
export function graphOutputLimit(maxChars?: number) {
  return maxChars !== undefined && Number.isFinite(maxChars)
    ? Math.max(1_000, Math.floor(maxChars)) : DEFAULT_INTERCEPT_CHARS;
}

// Account for the whole JSON envelope, escaped strings, array separators,
// and both endpoint IDs. Never cut the serialized JSON in the middle.
function preview(
  graph: WorkspaceProjectGraphResult,
  limit: number,
  overview: boolean,
  measure: (text: string) => number,
): DisplayGraph {
  const size = (value: unknown) => measure(JSON.stringify(value));
  const textWithin = (text: string, budget: number) => {
    for (let max = budget; max > 0; max = Math.floor(max / 2)) {
      const value = excerpt(text, max);
      if (size(value) - 2 <= budget) return value;
    }
    return '';
  };
  const result: DisplayGraph = {
    root: textWithin(graph.root, 80),
    tree: '',
    files: [], nodes: [], edges: [],
    summary: { ...graph.summary, truncated: true },
    truncated: true,
    message: overview
      ? '项目概览已截断。仅展示文件、部分符号及文件间关系，统计按原图计算。'
      : '项目图已截断，统计按原图计算。可用 relativePath 指定目录或用 lookup 查询符号。',
  };
  if (graph.degraded) {
    result.degraded = true;
    result.degradedReason = textWithin(graph.degradedReason ?? '', 100);
  }

  let remaining = limit - size(result);
  result.tree = textWithin(graph.tree, graph.files.length ? Math.floor(remaining / 6) : remaining);
  remaining -= size(result.tree) - 2;
  let omitted = graph.truncated || graph.summary.truncated || result.tree !== graph.tree || result.root !== graph.root;

  const byId = buildNodeMap(graph);
  const files = new Map(graph.files.map((file) => [file.path, file]));
  const first = new Set<string>();
  const endpoints = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.kind === 'contains') continue;
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to || !files.has(from.path) || !files.has(to.path)) continue;
    if (overview && (from.kind !== 'file' || to.kind !== 'file')) continue;
    first.add(from.path);
    first.add(to.path);
    endpoints.add(from.id);
    endpoints.add(to.id);
    break;
  }

  const kept = new Set<string>();
  const fileNodes = new Map<string, ProjectGraphNode>();
  const symbols = new Map<string, ProjectGraphNode[]>();
  for (const node of graph.nodes) {
    if (node.kind === 'file') fileNodes.set(node.path, node);
    else if (node.symbol) {
      const list = symbols.get(node.path) ?? [];
      if (endpoints.has(node.id)) {
        list.unshift(node);
        if (list.length > 3) list.pop();
      } else if (list.length < 3) list.push(node);
      symbols.set(node.path, list);
    }
  }

  // Prefer at least one connected pair before spending space on other
  // high-ranked files. For tiny budgets, shrink the symbol list first.
  const reserve = first.size ? Math.floor(remaining / 5) : 0;
  const append = (path: string) => {
    const file = files.get(path)!;
    const node = fileNodes.get(path);
    if (!node) return;
    const entry = { path, language: file.language, bytes: file.bytes, symbols: [] as typeof file.symbols };
    const fileNode = { id: node.id, kind: node.kind, path, label: node.label };
    const cost = size(entry) + size(fileNode) + 2;
    if (cost > remaining - reserve) return;
    result.files.push(entry);
    result.nodes.push(fileNode);
    kept.add(node.id);
    remaining -= cost;
    if (first.has(path) && result.files.length < first.size && remaining < 1_000) {
      if (file.symbols.length) omitted = true;
      return;
    }
    for (const candidate of symbols.get(path) ?? []) {
      const symbol = { ...candidate.symbol!, signature: excerpt(candidate.symbol!.signature ?? '', 120) };
      if (symbol.signature !== candidate.symbol!.signature) omitted = true;
      const symbolNode = { ...candidate, symbol };
      const cost = size(symbol) + 1 + (overview ? 0 : size(symbolNode) + 1);
      if (cost > remaining - reserve) break;
      entry.symbols.push(symbol);
      if (!overview) {
        result.nodes.push(symbolNode);
        kept.add(candidate.id);
      }
      remaining -= cost;
    }
    if (entry.symbols.length < file.symbols.length) omitted = true;
  };
  for (const path of first) append(path);
  for (const path of files.keys()) {
    if (remaining - reserve < 100) break;
    if (!first.has(path)) append(path);
  }
  for (const edge of graph.edges) {
    if (edge.kind === 'contains' || !kept.has(edge.from) || !kept.has(edge.to)) continue;
    const link = { ...edge };
    deleteField(link, 'id');
    const cost = size(link) + 1;
    if (cost > remaining) {
      omitted = true;
      break;
    }
    result.edges.push(link);
    remaining -= cost;
  }
  if (overview && !omitted && result.files.length === graph.files.length) {
    result.truncated = false;
    result.summary.truncated = false;
    result.message = '项目概览，展示文件、符号骨架及文件间关系。';
  }
  return result;
}

/** The agent's output limiter counts UTF-16 code units. Match its configured
 *  intercept, including the 1,000 character minimum in the settings form. */
export function projectGraphToolResult(
  graph: WorkspaceProjectGraphResult,
  options: { maxChars?: number; overview?: boolean } = {},
): DisplayGraph {
  const limit = Math.min(graphOutputLimit(options.maxChars), options.overview ? DEFAULT_MIDDLE_KEEP_CHARS : Infinity);
  // Each full node has at least kind, id, path and label. Avoid cloning and
  // serializing a graph already known to exceed the tool budget.
  if (!options.overview && graph.nodes.length * 40 + graph.tree.length <= limit) {
    const copy = structuredClone(graph);
    stripCoreNoise(copy);
    keepFirstSignatureLine(copy);
    if (JSON.stringify(copy).length <= limit) return copy;
  }
  return preview(graph, limit, !!options.overview, (text) => text.length);
}
