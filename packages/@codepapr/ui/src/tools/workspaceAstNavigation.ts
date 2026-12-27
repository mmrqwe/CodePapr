import {
  extractStructuralSymbols, findSymbolAtPosition, findWorkspaceSymbolImplementations,
  identifierAtPosition, lookupWorkspaceSymbols,
} from '@codepapr/core';
import type {
  ProjectGraphNode, WorkspaceHost, WorkspaceLanguagePositionArgs, WorkspaceProjectGraphResult,
} from '@codepapr/core';

export interface NavigationInput extends WorkspaceLanguagePositionArgs {
  includeDeclaration?: boolean;
  query?: string;
}

export interface AstRequest {
  host: WorkspaceHost;
  input: NavigationInput;
  signal?: AbortSignal;
  graph: () => Promise<WorkspaceProjectGraphResult>;
}

const unavailable = {
  available: false, source: 'ast', confidence: 'low', message: 'AST 未能在该位置定位唯一符号。',
} as const;
const available = { available: true, source: 'ast', confidence: 'medium' } as const;

async function sourceText({ host, input, signal }: AstRequest) {
  const file = await host.readTextFile({ relativePath: input.relativePath, maxBytes: 1_000_000 });
  signal?.throwIfAborted();
  if (file.truncatedByBytes || file.truncatedByRange || file.locationLine != null) return;
  return file.content;
}

async function target(request: AstRequest) {
  const { relativePath, line, column } = request.input;
  let name: string | undefined;
  if (column != null) {
    const text = await sourceText(request);
    if (text === undefined) return;
    name = identifierAtPosition(text, line, column, relativePath) ?? undefined;
    if (!name && column !== 1) return;
  }
  const graph = await request.graph();
  request.signal?.throwIfAborted();
  let node = findSymbolAtPosition(graph, relativePath, line, column ?? 1, name);
  // Editors often send column 1 for a whole declaration line (indent or keyword).
  if (column === 1 && (!node || !name)) {
    node = findSymbolAtPosition(graph, relativePath, line, 1);
    if (node?.symbol?.line !== line) return;
  }
  return node?.symbol ? { graph, node } : undefined;
}

function location(node: ProjectGraphNode) {
  return { relativePath: node.path, line: node.symbol!.line, column: (node.symbol!.character ?? 0) + 1 };
}

export async function definition(request: AstRequest) {
  const found = await target(request);
  if (!found) return { ...unavailable, locations: [] };
  return { ...available, locations: [location(found.node)], message: '基于 AST 项目图的定义位置。' };
}

export async function references(request: AstRequest) {
  const found = await target(request);
  if (!found) return { ...unavailable, locations: [] };
  const { graph, node } = found;
  const incoming = graph.edges.filter(edge => edge.to === node.id &&
    (edge.kind === 'calls' || edge.kind === 'extends' || edge.kind === 'implements'));
  const byId = new Map(incoming.map(edge => [edge.from, edge]));
  const locations = request.input.includeDeclaration !== false ? [location(node)] : [];
  for (const from of graph.nodes) {
    const edge = byId.get(from.id);
    if (!from.symbol || !edge) continue;
    locations.push(edge.line != null && edge.character != null
      ? { relativePath: from.path, line: edge.line, column: edge.character + 1 }
      : location(from));
    if (locations.length === 100) break;
  }
  return { ...available, locations, message: '每个直接引用者列出首个调用或其声明位置，最多 100 项。' };
}

export async function implementation(request: AstRequest) {
  const found = await target(request);
  if (!found) return { ...unavailable, locations: [] };
  const result = findWorkspaceSymbolImplementations(found.graph, { symbolId: found.node.id });
  const ids = new Set(result.implementations.map(match => match.symbolId));
  const locations = found.graph.nodes.filter(n => ids.has(n.id) && n.symbol).map(location);
  return { ...available, locations, message: '基于 AST 项目图的实现查找。' };
}

export async function hover(request: AstRequest) {
  const found = await target(request);
  if (!found) return unavailable;
  const symbol = found.node.symbol!;
  const contents = symbol.signature || symbol.kind + ' ' + symbol.name;
  return { ...available, contents, message: '基于 AST 的符号签名（无类型信息）。' };
}

export async function prepare(request: AstRequest) {
  const found = await target(request);
  if (!found) return { ...unavailable, items: [] };
  const { node } = found;
  return { ...available, items: [{ name: node.symbol!.name, kind: node.symbol!.kind, ...location(node) }] };
}

export function calls(direction: 'incoming' | 'outgoing') {
  return async (request: AstRequest) => {
    const found = await target(request);
    if (!found) return { ...unavailable, calls: [] };
    const { graph, node } = found;
    const ids = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.kind !== 'calls') continue;
      if (direction === 'incoming' && edge.to === node.id) ids.add(edge.from);
      if (direction === 'outgoing' && edge.from === node.id) ids.add(edge.to);
    }
    const calls = graph.nodes.filter(n => n.symbol && ids.has(n.id)).slice(0, 100)
      .map(n => ({ name: n.symbol!.name, ...location(n) }));
    return { ...available, calls, message: '基于 AST 项目图的直接调用，最多 100 项。' };
  };
}

export async function workspaceSymbols(request: AstRequest) {
  const graph = await request.graph();
  request.signal?.throwIfAborted();
  const lookup = lookupWorkspaceSymbols(graph, { query: request.input.query, limit: 50 });
  const symbols = lookup.matches.map(m => ({
    name: m.name, kind: m.kind, relativePath: m.path, line: m.line ?? 1, column: 1,
    ...(m.containerName ? { containerName: m.containerName } : {}),
  }));
  return { ...available, symbols, message: '基于 AST 项目图的工作区符号检索。' };
}

export async function documentSymbols(request: AstRequest) {
  const text = await sourceText(request);
  if (text === undefined) return { ...unavailable, symbols: [], message: '文件未被完整读取，无法生成大纲。' };
  const { relativePath } = request.input;
  const symbols = extractStructuralSymbols(relativePath, text).map(s => ({
    name: s.name, kind: s.kind, relativePath, line: s.line, column: (s.character ?? 0) + 1,
    ...(s.containerName ? { containerName: s.containerName } : {}),
    ...(s.endLine != null ? { endLine: s.endLine } : {}),
    ...(s.endCharacter != null ? { endColumn: s.endCharacter + 1 } : {}),
  }));
  return { ...available, symbols, message: '基于 AST 的文件符号大纲。' };
}
