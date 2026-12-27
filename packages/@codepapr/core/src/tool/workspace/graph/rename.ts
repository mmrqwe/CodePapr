import type { ProjectGraphNode, WorkspaceProjectGraphResult } from '../../projectGraph';
import { normalizeGraphPath } from './graphUtils';
import { maskGraphNonCode, maskNonCode } from './codeMask';
import { buildNodeMap } from './graphTraversal';

export interface ProjectGraphRenameParams {
  relativePath: string;
  line: number;
  character: number;
  newName: string;
  graph: WorkspaceProjectGraphResult;
}

export interface ProjectGraphRenameResult {
  ok: boolean;
  changedFiles: string[];
  appliedEdits: number;
  message: string;
}

export interface ProjectGraphRenameEdit {
  line: number;
  startColumn: number;
  endColumn: number;
  replacement: string;
}

export interface ProjectGraphRenamePlan {
  symbol: ProjectGraphNode | null;
  oldName: string;
  targetFiles: string[];
}

export function planProjectGraphRename(
  params: ProjectGraphRenameParams,
): ProjectGraphRenamePlan {
  const symbol = findSymbolAtPosition(params.graph, params.relativePath, params.line, params.character);
  if (!symbol || !symbol.symbol) {
    return { symbol: null, oldName: '', targetFiles: [] };
  }
  return {
    symbol,
    oldName: symbol.symbol.name,
    targetFiles: collectRenameTargetFiles(params.graph, symbol),
  };
}

function collectRenameTargetFiles(
  graph: WorkspaceProjectGraphResult,
  symbol: ProjectGraphNode,
): string[] {
  const nodeMap = buildNodeMap(graph);
  const name = symbol.symbol?.name;
  if (!name) return [];
  // Lexical edits cannot safely distinguish homonyms in the same file.
  const conflicts = new Set(graph.nodes
    .filter(node => node.id !== symbol.id && node.symbol?.name === name)
    .map(node => node.path));
  if (conflicts.has(symbol.path)) return [];
  const files = new Set([symbol.path]);
  const forwarding = new Map<string, string[]>();
  for (const edge of graph.edges) {
    const from = nodeMap.get(edge.from);
    if (!from || conflicts.has(from.path)) continue;
    if (edge.to === symbol.id && edge.kind !== 'contains') {
      if (edge.kind !== 'imports' || !edge.label || edge.label === name) files.add(from.path);
    }
    if (edge.kind === 'reexports' && from.kind === 'file') {
      const paths = forwarding.get(edge.to) ?? [];
      paths.push(from.id);
      forwarding.set(edge.to, paths);
    }
  }
  if (symbol.symbol?.exported) {
    const pending = new Set(['file:' + symbol.path]);
    for (const id of pending) {
      for (const exporter of forwarding.get(id) ?? []) {
        pending.add(exporter);
        files.add(nodeMap.get(exporter)!.path);
      }
    }
  }
  return [...files];
}

/** Resolve the declaration covering a one-based cursor. With a token, prefer
 * the containing symbol's own graph links over guesses by workspace name. */
export function findSymbolAtPosition(
  graph: WorkspaceProjectGraphResult,
  relativePath: string,
  line: number,
  character: number,
  identifier?: string,
): ProjectGraphNode | null {
  const path = normalizeGraphPath(relativePath);
  const column = character - 1;
  const local = graph.nodes.filter(node => node.path === path && node.kind === 'symbol' && node.symbol);
  let owner: ProjectGraphNode | null = null;
  for (const node of local) {
    const s = node.symbol!;
    if (s.line > line || (s.endLine != null && s.endLine < line)) continue;
    if (s.endLine === line && s.endCharacter != null && s.endCharacter <= column) continue;
    if (s.line === line && s.character != null && s.character > column && column !== 0) continue;
    const prior = owner?.symbol;
    if (!prior || s.line > prior.line ||
      (s.line === prior.line && column > 0 && (s.character ?? 0) > (prior.character ?? 0))) {
      owner = node;
    }
  }
  if (!identifier || owner?.symbol?.name === identifier) return owner;
  const sameName = local.filter(node => node.symbol!.name === identifier);
  const declaredHere = sameName.filter(node => node.symbol!.line === line);
  if (declaredHere.length === 1) return declaredHere[0];

  const links = new Set<string>();
  const imports = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.from === owner?.id && (edge.kind === 'calls' || edge.kind === 'extends' || edge.kind === 'implements')) {
      if (edge.label?.split('.').at(-1) !== identifier) continue;
      if (edge.line === line && edge.character != null &&
        column >= edge.character && column <= edge.character + identifier.length) {
        return graph.nodes.find(node => node.id === edge.to && node.symbol) ?? null;
      }
      links.add(edge.to);
    }
    if (edge.from === 'file:' + path && edge.kind === 'imports' && edge.label === identifier) {
      imports.add(edge.to);
    }
  }
  const ids = links.size ? links : imports;
  if (ids.size) {
    const matches = graph.nodes.filter(node => ids.has(node.id) && node.symbol);
    return matches.length === 1 ? matches[0] : null;
  }
  return sameName.length === 1 ? sameName[0] : null;
}

/** 在指定文件中按名称查找符号节点（用于按位置实际标识符重新解析）。 */
export function findSymbolByNameInFile(
  graph: WorkspaceProjectGraphResult,
  relativePath: string,
  name: string,
): ProjectGraphNode | null {
  const path = normalizeGraphPath(relativePath);
  for (const node of graph.nodes) {
    if (node.kind === 'symbol' && node.path === path && node.symbol?.name === name) {
      return node;
    }
  }
  return null;
}

/** 为已知符号节点重新生成重命名计划。 */
export function replanProjectGraphRenameForSymbol(
  graph: WorkspaceProjectGraphResult,
  symbol: ProjectGraphNode,
): ProjectGraphRenamePlan {
  return {
    symbol,
    oldName: symbol.symbol?.name ?? '',
    targetFiles: collectRenameTargetFiles(graph, symbol),
  };
}

/** 提取文件内容中覆盖 (line, character) 的标识符；character 为 1 基列号。
 *  位置不在任何标识符上时返回 null。 */
export function identifierAtPosition(
  content: string,
  line: number,
  character: number,
  path?: string,
): string | null {
  if (!Number.isInteger(character) || character < 1) return null;
  const text = maskedSource(content, path).split(/\r?\n/)[line - 1];
  if (!text || character > text.length + 1) return null;
  for (const match of text.matchAll(/[\p{ID_Continue}$]+/gu)) {
    if (character - 1 < match.index) return null;
    if (character - 1 <= match.index + match[0].length) return match[0];
  }
  return null;
}

function maskedSource(content: string, path?: string) {
  return path ? maskGraphNonCode(path, content) : maskNonCode(content, 'mixed');
}

export function computeRenameEditsForContent(
  content: string,
  oldName: string,
  newName: string,
  path?: string,
): ProjectGraphRenameEdit[] {
  const edits: ProjectGraphRenameEdit[] = [];
  if (!oldName || !newName || oldName === newName) return edits;
  const lines = maskedSource(content, path).split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    if (!line.includes(oldName)) continue;
    for (const match of line.matchAll(/[\p{ID_Continue}$]+/gu)) {
      if (match[0] !== oldName) continue;
      edits.push({
        line: i + 1,
        startColumn: match.index,
        endColumn: match.index + oldName.length,
        replacement: newName,
      });
    }
  }
  return edits;
}

export function applyRenameEditsToContent(
  content: string,
  edits: readonly ProjectGraphRenameEdit[],
): string {
  if (edits.length === 0) return content;
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1);
  }
  const chunks: string[] = [];
  let cursor = 0;
  const ordered = [...edits].sort((a, b) => a.line - b.line || a.startColumn - b.startColumn);
  for (const { line, startColumn, endColumn, replacement } of ordered) {
    if (!Number.isInteger(line) || line < 1 || line > starts.length ||
      !Number.isInteger(startColumn) || !Number.isInteger(endColumn) || startColumn < 0 || endColumn <= startColumn) continue;
    const start = starts[line - 1] + startColumn;
    const end = starts[line - 1] + endColumn;
    let lineEnd = line === starts.length ? content.length : starts[line] - 1;
    if (content[lineEnd - 1] === '\r') lineEnd--;
    if (start < cursor || end > lineEnd) continue;
    chunks.push(content.slice(cursor, start), replacement);
    cursor = end;
  }
  chunks.push(content.slice(cursor));
  return chunks.join('');
}
