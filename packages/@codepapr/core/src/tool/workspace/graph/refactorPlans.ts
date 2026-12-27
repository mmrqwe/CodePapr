import type { WorkspaceProjectGraphResult } from '../../projectGraph';
import { capitalize, escapeRegExp, extractParams, getExtension } from './graphUtils';
import { isCallableSymbolKind, isTypeSymbolKind } from './graphSymbols';
import { buildEdgeMaps, buildNodeMap } from './graphTraversal';
import { countFunctionLines, countFunctionLinesIndentBased, isIndentationBasedLanguage } from './codeMetrics';
import { maskNonCode } from './codeMask';
import { importsForDefinition, moveTarget, occupiedPaths, relativeModulePath } from './moveSymbol';

export interface ExtractMethodPlan {
  symbolId: string;
  name: string;
  path: string;
  startLine: number;
  endLine: number;
  extractedName: string;
  parameters: string[];
  returnType: string;
  reason: string;
}

export interface MoveSymbolEdits {
  symbolId: string;
  symbolName: string;
  sourcePath: string;
  targetPath: string;
  newFileContent: string;
  importAdditions: Array<{ filePath: string; importStatement: string }>;
  sourceDeletion: { startLine: number; endLine: number };
  reason: string;
}

export interface InlineVariablePlan {
  symbolId: string;
  variableName: string;
  path: string;
  definitionLine: number;
  definitionValue: string;
  usageSites: Array<{ path: string; line: number; column: number }>;
  reason: string;
}

export interface InlineVariableSuggestion {
  symbolId: string;
  variableName: string;
  path: string;
  line: number;
  usageCount: number;
  reason: string;
}

export function planExtractMethod(
  symbolId: string,
  graph: WorkspaceProjectGraphResult,
  fileContents: Record<string, { content: string; bytes: number }>,
  newName?: string,
): ExtractMethodPlan | null {
  const node = graph.nodes.find((n) => n.id === symbolId);
  if (!node || !node.symbol || !isCallableSymbolKind(node.symbol.kind)) return null;

  const content = fileContents[node.path]?.content;
  if (!content) return null;

  const funcLines = isIndentationBasedLanguage(node.path, node.language)
    ? countFunctionLinesIndentBased(content, node.symbol.line)
    : countFunctionLines(content, node.symbol.line);
  if (funcLines < 15) return null;

  const calledBy = graph.edges.filter((e) => e.to === symbolId && e.kind === 'calls');
  const params = extractParams(node.symbol.signature);
  const returnType = inferReturnType(node.symbol.signature);
  const extractedName = newName ?? `extracted${capitalize(node.symbol.name)}`;

  return {
    symbolId,
    name: node.symbol.name,
    path: node.path,
    startLine: node.symbol.line,
    endLine: node.symbol.line + funcLines - 1,
    extractedName,
    parameters: params,
    returnType,
    reason: `函数 ${node.symbol.name} 有 ${funcLines} 行，被 ${calledBy.length} 处调用，可提取为独立方法以提升可读性。`,
  };
}

export function planMoveSymbol(
  symbolId: string,
  graph: WorkspaceProjectGraphResult,
  fileContents: Record<string, { content: string; bytes: number }>,
): MoveSymbolEdits | null {
  const node = graph.nodes.find((n) => n.id === symbolId);
  if (!node || !node.symbol) return null;
  if (!isTypeSymbolKind(node.symbol.kind)) return null;

  const nodeMap = buildNodeMap(graph);
  const importers = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.to !== symbolId) continue;
    const fromNode = nodeMap.get(edge.from);
    if (fromNode && fromNode.path !== node.path) importers.add(fromNode.path);
  }
  if (importers.size < 2) return null;

  const { name, line } = node.symbol;
  const targetPath = moveTarget(node.path, name, occupiedPaths(graph, fileContents));
  const source = fileContents[node.path]?.content;
  if (!targetPath || !source || node.symbol.containerName) return null;
  const indented = isIndentationBasedLanguage(node.path, node.language);
  const code = maskNonCode(source, indented ? 'python' : 'c-like').split(/\r?\n/);
  if (!code[line - 1]?.match(/[\p{ID_Continue}$]+/gu)?.includes(name)) return null;
  const length = indented ? countFunctionLinesIndentBased(code, line) : countFunctionLines(code, line);
  if (!length) return null;

  const lines = source.split(/\r?\n/);
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  let startLine = line;
  while (startLine > 1 && /^\s*(?:\/\/|\/\*|\*|#|@)/.test(lines[startLine - 2])) startLine--;
  const endLine = line + length - 1;
  const definition = lines.slice(startLine - 1, endLine).join(newline);
  const ext = getExtension(node.path);
  const imports = importsForDefinition(source, definition, ext);
  const newFileContent = [...imports, ...(imports.length ? [''] : []), definition, ''].join(newline);
  const importAdditions = [...importers].flatMap(filePath => {
    const statement = buildImportStatement(name, filePath, targetPath, ext, /\bexport\s+default\b/.test(code[line - 1]));
    return statement ? [{ filePath, importStatement: statement }] : [];
  });

  return {
    symbolId,
    symbolName: node.symbol.name,
    sourcePath: node.path,
    targetPath,
    newFileContent,
    importAdditions,
    sourceDeletion: { startLine, endLine },
    reason: `${node.symbol.name} 被 ${importers.size} 个文件引用，可独立为 ${targetPath} 以提高模块化。`,
  };
}

export function planInlineVariable(
  symbolId: string,
  graph: WorkspaceProjectGraphResult,
  fileContents: Record<string, { content: string; bytes: number }>,
): InlineVariablePlan | null {
  const node = graph.nodes.find((n) => n.id === symbolId);
  if (!node || !node.symbol) return null;

  const kind = node.symbol.kind.toLowerCase();
  if (kind !== 'variable' && kind !== 'constant' && kind !== 'const' && kind !== 'let') return null;

  const content = fileContents[node.path]?.content;
  if (!content) return null;

  const lines = content.split(/\r?\n/);
  const defLine = lines[node.symbol.line - 1];
  if (!defLine) return null;

  const varName = node.symbol.name;
  const declaration = new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var|val)\\s+${escapeRegExp(varName)}(?:\\s*:[^=]+)?\\s*=\\s*`);
  const prefix = declaration.exec(defLine);
  if (!prefix) return null;
  const masked = maskNonCode(defLine, 'c-like');
  const semicolon = masked.indexOf(';', prefix[0].length);
  if (semicolon >= 0 && masked.slice(semicolon + 1).trim()) return null;
  const definitionValue = defLine.slice(prefix[0].length, semicolon < 0 ? undefined : semicolon).trim();
  if (!definitionValue) return null;

  const usageSites: InlineVariablePlan['usageSites'] = [];
  const candidatePaths = new Set([node.path]);
  const nodes = buildNodeMap(graph);
  for (const edge of graph.edges) {
    if (edge.to !== symbolId || edge.kind !== 'imports' || (edge.label && edge.label !== varName)) continue;
    const importer = nodes.get(edge.from);
    if (importer) candidatePaths.add(importer.path);
  }
  for (const path of candidatePaths) {
    const source = fileContents[path]?.content;
    if (!source) continue;
    const code = maskNonCode(source, 'c-like').split(/\r?\n/);
    for (const [index, line] of code.entries()) {
      if (path === node.path && index + 1 === node.symbol.line) continue;
      if (!line.includes(varName) || /^\s*(?:import\b|export\s*\{)/.test(line)) continue;
      for (const match of line.matchAll(/[\p{ID_Continue}$]+/gu)) {
        if (match[0] !== varName || /\.\s*$/.test(line.slice(0, match.index))) continue;
        if (/^\s*(?:[+\-*/]?=[^=>]|\+\+|--)/.test(line.slice(match.index + varName.length))) return null;
        usageSites.push({ path, line: index + 1, column: match.index + 1 });
      }
    }
  }

  if (usageSites.length === 0) return null;

  return {
    symbolId,
    variableName: varName,
    path: node.path,
    definitionLine: node.symbol.line,
    definitionValue,
    usageSites,
    reason: `${varName} 仅使用 ${usageSites.length} 次，可以内联以减少间接引用。`,
  };
}

export function suggestInlineVariables(
  graph: WorkspaceProjectGraphResult,
): InlineVariableSuggestion[] {
  const suggestions: InlineVariableSuggestion[] = [];
  const edgeMap = buildEdgeMaps(graph);

  for (const node of graph.nodes) {
    if (node.kind !== 'symbol' || !node.symbol) continue;

    const kind = node.symbol.kind.toLowerCase();
    if (kind !== 'variable' && kind !== 'constant' && kind !== 'const' && kind !== 'let') continue;

    const outgoing = (edgeMap.outgoing.get(node.id) ?? []).filter((e) => e.kind !== 'contains');
    const incoming = (edgeMap.incoming.get(node.id) ?? []).filter((e) => e.kind !== 'contains');
    const usageCount = outgoing.length + incoming.length;

    if (usageCount <= 3 && usageCount > 0) {
      suggestions.push({
        symbolId: node.id,
        variableName: node.symbol.name,
        path: node.path,
        line: node.symbol.line,
        usageCount,
        reason: `${node.symbol.name} 仅使用 ${usageCount} 次，可考虑内联。`,
      });
    }
  }

  return suggestions;
}

function inferReturnType(signature: string): string {
  const arrowMatch = signature.match(/=>\s*([A-Za-z_<>[\]]+)/);
  if (arrowMatch) return arrowMatch[1];
  const colonMatch = signature.match(/:\s*([A-Za-z_<>[\]]+)\s*$/);
  if (colonMatch) return colonMatch[1];
  return 'void';
}

function buildImportStatement(name: string, from: string, target: string, ext: string, isDefault: boolean): string {
  const modulePath = relativeModulePath(from, target);
  if (ext === 'py') {
    const path = modulePath.replace(/^(?:\.\.\/)+/, prefix => '.'.repeat(prefix.length / 3 + 1))
      .replace(/^\.\//, from.includes('/') ? '.' : '').replace(/\//g, '.');
    return `from ${path} import ${name}`;
  }
  if (ext === 'rs') {
    const path = target.replace(/^(?:.*\/)?src\//, '').replace(/\.rs$/, '').replace(/\//g, '::');
    return `use crate::${path}::${name};`;
  }
  // Package-level bindings such as Java and Go keep the same package.
  if (!/^[cm]?[jt]sx?$/.test(ext)) return '';
  const binding = isDefault ? name : `{ ${name} }`;
  return `import ${binding} from '${modulePath.replace(/'/g, "\\'")}';`;
}
