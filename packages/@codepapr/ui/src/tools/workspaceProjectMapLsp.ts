import { invoke } from '@tauri-apps/api/core';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { IS_LITE } from '../buildFlavor';
import { describeLspSupport } from '../utils/lspSupport';
import { extractStructuralSymbols, workspaceFileUri } from '@codepapr/core';
import { graphBatches } from './graphBatches';
import { lspBatchDeadline } from './lspBatchDeadline';
import { withLspPoolHandles } from './lspConnectionPool';
export { globalLspPool, withLspPoolHandles, type LspConnectionHandle, type LspConnectionPool } from './lspConnectionPool';
import type { WorkspaceMapSymbolSummary } from './workspaceToolUtils';

interface ProjectMapFileContent {
  content: string;
  bytes: number;
}

interface LspPosition {
  line?: number;
  character?: number;
}

interface LspRange {
  start?: LspPosition;
  end?: LspPosition;
}

interface LspLocation {
  uri?: string;
  range?: LspRange;
}

interface LspDocumentSymbolLike {
  name?: string;
  detail?: string;
  kind?: number;
  containerName?: string;
  range?: LspRange;
  selectionRange?: LspRange;
  location?: LspLocation;
  children?: LspDocumentSymbolLike[];
}

const LSP_SYMBOL_KIND_LABELS: Record<number, string> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enum-member',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'type-parameter',
};

const CONTAINER_SYMBOL_KINDS = new Set([
  'class',
  'interface',
  'enum',
  'namespace',
  'module',
  'package',
  'struct',
  'object',
  'function',
  'method',
  'constructor',
]);

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export { workspaceFileUri };

function isProjectMapLspLanguage(languageId: string): boolean {
  // 所有有 LSP 支持的语言都使用 LSP
  return describeLspSupport(languageId) !== null;
}

function lspSymbolKindLabel(kind: number | undefined): string {
  if (typeof kind !== 'number' || !Number.isFinite(kind)) {
    return 'symbol';
  }

  return LSP_SYMBOL_KIND_LABELS[Math.trunc(kind)] ?? 'symbol';
}

function symbolPosition(symbol: LspDocumentSymbolLike) {
  const start = symbol.selectionRange?.start;
  const line = [start?.line, symbol.range?.start?.line, symbol.location?.range?.start?.line]
    .find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ?? 0;
  const character = start?.character;
  const end = symbol.range?.end;
  const endLine = end?.line;
  const endCharacter = end?.character;
  const hasBody = typeof endLine === 'number' && Number.isSafeInteger(endLine)
    && typeof endCharacter === 'number' && Number.isSafeInteger(endCharacter) && endCharacter >= 0
    && (endLine > line || (endLine === line && typeof character === 'number'
      && endCharacter > character + (symbol.name?.length ?? 0)));
  return {
    line: line + 1,
    ...(hasBody ? { endLine: endLine + 1, endCharacter } : {}),
    ...(start?.line === line && typeof character === 'number' && Number.isSafeInteger(character) && character >= 0
      ? { character } : {}),
  };
}

function buildLspSymbolSignature(
  name: string,
  containerName: string | undefined,
  detail: string | undefined
): string {
  const qualifiedName = containerName ? `${containerName}.${name}` : name;
  const normalizedDetail = detail ? collapseWhitespace(detail) : '';
  if (!normalizedDetail) {
    return qualifiedName;
  }

  if (/^[<([:]/.test(normalizedDetail)) {
    return `${qualifiedName}${normalizedDetail}`;
  }

  return `${qualifiedName} ${normalizedDetail}`;
}

export function normalizeProjectMapDocumentSymbols(
  result: unknown,
  maxSymbols: number = 8
): WorkspaceMapSymbolSummary[] {
  if (!Array.isArray(result)) return [];
  const symbols: WorkspaceMapSymbolSummary[] = [];
  const limit = Math.max(1, maxSymbols);
  const pending: Array<{ items: unknown[]; index: number; parent?: string }> = [{ items: result, index: 0 }];
  while (pending.length && symbols.length < limit) {
    const group = pending[pending.length - 1];
    if (group.index === group.items.length) {
      pending.pop();
      continue;
    }
    const raw = group.items[group.index++];
    if (!raw || typeof raw !== 'object') continue;
    const symbol = raw as LspDocumentSymbolLike;
    const name = typeof symbol.name === 'string' ? collapseWhitespace(symbol.name) : '';
    const containerName = (typeof symbol.containerName === 'string' && collapseWhitespace(symbol.containerName))
      || group.parent;
    const kind = lspSymbolKindLabel(symbol.kind);
    if (name) {
      const detail = typeof symbol.detail === 'string' ? symbol.detail : undefined;
      symbols.push({
        name, kind, signature: buildLspSymbolSignature(name, containerName, detail),
        ...symbolPosition(symbol), containerName, exported: !containerName,
      });
    }
    if (Array.isArray(symbol.children) && symbol.children.length) {
      const parent = name && CONTAINER_SYMBOL_KINDS.has(kind) ? name : containerName;
      pending.push({ items: symbol.children, index: 0, parent });
    }
  }
  return symbols;
}

// Some documentSymbol providers return just the name, or classify all arrow
// functions as constants. Keep the server's symbol set and ranges, and recover
// the declaration from the exact same file snapshot, never by name alone.
function applyTypeScriptDeclarations(path: string, content: string, symbols: WorkspaceMapSymbolSummary[]) {
  if (!symbols.length || !/\.[cm]?[jt]sx?$/i.test(path)) return;
  const declarations = new Map<string, WorkspaceMapSymbolSummary[]>();
  const key = (s: WorkspaceMapSymbolSummary) => [s.line, s.containerName, s.name].join('\0');
  for (const declaration of extractStructuralSymbols(path, content)) {
    const id = key(declaration);
    const matches = declarations.get(id) ?? [];
    matches.push(declaration);
    declarations.set(id, matches);
  }
  for (const symbol of symbols) {
    const matches = declarations.get(key(symbol));
    const decl = matches?.length === 1 ? matches[0] : matches?.find(d => d.character === symbol.character);
    if (!decl) continue;
    if ((symbol.kind === 'constant' || symbol.kind === 'variable' || symbol.kind === 'property')
        && (decl.kind === 'function' || decl.kind === 'method')) symbol.kind = decl.kind;
    symbol.exported = decl.exported;
    if (decl.async) symbol.async = true;
    if (decl.kind === symbol.kind && decl.signature) symbol.signature = decl.signature;
    symbol.character ??= decl.character;
    if (symbol.endLine == null) {
      symbol.endLine = decl.endLine;
      symbol.endCharacter = decl.endCharacter;
    }
  }
}

interface SymbolOutput {
  path: string;
  result: unknown;
  builtin?: boolean;
  error?: string | null;
}

export const LSP_BATCH_SYMBOLS_DEADLINE_MS = 12_000;

export async function resolveProjectMapSymbolOverrides(
  workspacePath: string,
  fileContents: Record<string, ProjectMapFileContent>,
  maxSymbols: number,
  concurrencyLimit: number = 5,
  cancellation?: AbortSignal | (() => boolean),
  deadlineMs: number = LSP_BATCH_SYMBOLS_DEADLINE_MS,
): Promise<Record<string, WorkspaceMapSymbolSummary[]>> {
  const overrides: Record<string, WorkspaceMapSymbolSummary[]> = {};
  if (IS_LITE) return overrides;
  const deadline = lspBatchDeadline(deadlineMs, cancellation);
  if (deadline.stopped() || maxSymbols <= 0) return overrides;
  const supported: Array<{ path: string; languageId: string; content: string }> = [];
  for (const [path, { content }] of Object.entries(fileContents)) {
    const languageId = lspLanguageFromPath(path);
    if (languageId && isProjectMapLspLanguage(languageId)) supported.push({ path, languageId, content });
  }
  if (!supported.length) return overrides;

  // Send up to 40 documents per IPC. Workers pull the next chunk as soon as
  // one finishes, so a stalled language cannot hold up every other source.
  const width = Number.isFinite(concurrencyLimit) ? Math.max(1, Math.floor(concurrencyLimit)) : 5;
  const batches = graphBatches(supported, 40, file =>
    Math.max(file.content.length, fileContents[file.path].bytes));
  const count = Math.min(width, batches.length);
  let next = 0;
  const worker = async () => {
    while (next < batches.length && !deadline.stopped()) {
      const files = batches[next++];
      try {
        const outputs = await withLspPoolHandles(workspacePath, files.map(f => f.languageId), () =>
          deadline.run(() => invoke<SymbolOutput[]>('lsp_batch_symbols', { workspacePath, files })));
        if (!Array.isArray(outputs) || deadline.stopped()) continue;
        const requested = new Set(files.map(f => f.path));
        for (const output of outputs) {
          // Only an actual empty documentSymbol array is authoritative. A
          // fallback parser, an error or an invalid payload still needs AST.
          if (!output || output.error || output.builtin || !Array.isArray(output.result)
            || !requested.delete(output.path)) continue;
          const symbols = normalizeProjectMapDocumentSymbols(output.result, maxSymbols);
          applyTypeScriptDeclarations(output.path, fileContents[output.path].content, symbols);
          if (symbols.length || !output.result.length) overrides[output.path] = symbols;
        }
      } catch { /* Keep successes from other batches and use the AST fallback. */ }
    }
  };
  await Promise.all(Array.from({ length: count }, worker));
  return overrides;
}
