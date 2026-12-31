import { IS_LITE } from '../buildFlavor';
import { invoke } from '@tauri-apps/api/core';
import {
  enrichProjectGraphEdges, relativePathFromFileUri,
  type LspProjectGraphEnhancer, type WorkspaceProjectGraphResult,
} from '@codepapr/core';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { lspBatchDeadline } from './lspBatchDeadline';
import { withLspPoolHandles } from './lspConnectionPool';

export const DEFAULT_LSP_ENRICH_SYMBOLS = 80;
export const LSP_BATCH_ENRICH_DEADLINE_MS = 15_000;

type FileContents = Record<string, { content: string; bytes: number }>;
type Symbols = Parameters<LspProjectGraphEnhancer['enhanceReferences']>[2];

interface Enrichment {
  path: string;
  available?: boolean;
  error?: string | null;
  references: Array<{ uri: string; line: number; character: number; fromSymbol: string }>;
  inheritance: Array<{ fromSymbol: string; toSymbol: string; kind: 'extends' | 'implements' }>;
}

export function resolveLspReferencePath(workspacePath: string | undefined, uri: string): string | null {
  return workspacePath && uri ? relativePathFromFileUri(workspacePath, uri) : null;
}

function normalized(path: string) {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/');
}

// LSP and JS string offsets are UTF-16 code units. Prefer the actual selection
// (important for repeated names on one line). Non-LSP sources only have a line.
function positions(content: string, symbols: Symbols) {
  const lines = content.split(/\r\n|\r|\n/);
  const entries = [];
  for (const { name, line, kind, character } of symbols) {
    if (!name.trim() || !Number.isSafeInteger(line) || line < 1) continue;
    const text = lines[line - 1];
    if (!text) continue;
    let column = character;
    if (column == null || !Number.isSafeInteger(column) || column < 0 || column >= text.length) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp('(?:^|[^\\p{ID_Continue}$])(' + escaped + ')(?![\\p{ID_Continue}$])', 'u').exec(text);
      if (!match) continue;
      column = match.index + match[0].length - match[1].length;
    }
    entries.push({ name, line: line - 1, character: column, kind });
  }
  return entries;
}

export function createLspProjectGraphEnhancer(
  fileContents: FileContents, workspacePath?: string, signal?: AbortSignal,
): LspProjectGraphEnhancer {
  const deadline = lspBatchDeadline(LSP_BATCH_ENRICH_DEADLINE_MS, signal);
  const contents = new Map(Object.entries(fileContents).map(([path, source]) => [normalized(path), source.content]));
  const cache = new Map<string, Promise<Enrichment>>();

  async function read(path: string, symbols: Symbols): Promise<Enrichment> {
    const content = contents.get(path);
    const languageId = lspLanguageFromPath(path);
    if (!workspacePath || !content || !languageId || deadline.stopped()) throw new Error('LSP unavailable');
    const entries = positions(content, symbols);
    if (!entries.length) throw new Error('No matching symbol positions');
    const outputs = await withLspPoolHandles(workspacePath, [languageId], () =>
      deadline.run(() => invoke<Enrichment[]>('lsp_batch_enrich', {
        workspacePath, files: [{ path, languageId, content, symbols: entries }],
      })));
    const batch = Array.isArray(outputs) && outputs.find(item => item?.path && normalized(item.path) === path);
    if (!batch || batch.error || batch.available === false || !Array.isArray(batch.references)
      || !Array.isArray(batch.inheritance) || deadline.stopped()) throw new Error('LSP batch unavailable');
    return batch;
  }

  // Both edge kinds are derived from a single snapshot of each file.
  function batchFor(file: string, symbols: Symbols) {
    const path = normalized(file);
    let pending = cache.get(path);
    if (!pending) {
      pending = read(path, symbols);
      cache.set(path, pending);
    }
    return pending;
  }

  return {
    isCancelled: deadline.stopped,
    async enhanceReferences(path, _content, symbols) {
      const { references } = await batchFor(path, symbols);
      const result = [];
      for (const { uri, line, character, fromSymbol } of references) {
        const filePath = resolveLspReferencePath(workspacePath, uri);
        if (filePath) result.push({ filePath, line, character, fromSymbol, toSymbol: fromSymbol });
      }
      return result;
    },
    async enhanceInheritance(path, _content, symbols) {
      const { inheritance } = await batchFor(path, symbols);
      return inheritance.filter(item => item.kind === 'extends' || item.kind === 'implements');
    },
  };
}

export async function enrichWorkspaceProjectGraph(
  graph: WorkspaceProjectGraphResult,
  fileContents: FileContents,
  concurrency: number = 4,
  maxSymbols: number = DEFAULT_LSP_ENRICH_SYMBOLS,
  workspacePath?: string,
  signal?: AbortSignal,
  maxEdges?: number,
): Promise<WorkspaceProjectGraphResult> {
  if (IS_LITE || !workspacePath || signal?.aborted || !Object.keys(fileContents).length) return graph;
  const enhancer = createLspProjectGraphEnhancer(fileContents, workspacePath, signal);
  try {
    return await enrichProjectGraphEdges(graph, enhancer, fileContents, concurrency, maxSymbols, maxEdges);
  } catch {
    return graph;
  }
}
