import {
  extractStructuralSymbols, maskGraphNonCode, SymbolProviderRegistry, UnifiedSymbolDispatcher,
  type ProjectGraphSymbolSource, type SymbolProvider, type UnifiedSymbolDefinition,
  type SymbolSource, type ProviderCapability,
} from '@codepapr/core';
import { IS_LITE } from '../buildFlavor';
import { languageFromPath, lspLanguageFromPath } from '../utils/editorLanguage';
import { WorkspaceSymbolProvider, isProviderSupportedLanguage } from '../utils/workspaceSymbolProvider';
import {
  extractPatternSymbols, hasSelectorOutline, stubPatternFamily, TYPESCRIPT_AST_FAMILIES,
} from './projectMapPatterns';
import type { WorkspaceMapSymbolSummary } from './workspaceToolUtils';

interface SymbolResult {
  symbols: WorkspaceMapSymbolSummary[];
  symbolSource: ProjectGraphSymbolSource;
}

async function extractTypeScriptSymbols(path: string, content: string, maxSymbols: number) {
  // Vite must fold this branch before it discovers the dynamic compiler entry point.
  if (import.meta.env.MODE === 'lite') return extractPatternSymbols(path, content, maxSymbols);
  const { extractTypeScriptProjectMapSymbols } = await import('./workspaceProjectMapAst');
  return extractTypeScriptProjectMapSymbols(path, content, maxSymbols);
}

export async function extractGraphSymbols(
  path: string, content: string, limit: number, preferParsedExports = true,
): Promise<SymbolResult> {
  const family = stubPatternFamily(path);
  if (!family || limit <= 0) return { symbols: [], symbolSource: 'pattern' };
  if (hasSelectorOutline(family)) {
    return { symbols: extractPatternSymbols(path, content, limit), symbolSource: 'pattern' };
  }
  // The native declaration node omits its surrounding JS export statement.
  if (!IS_LITE && preferParsedExports && TYPESCRIPT_AST_FAMILIES.has(family) && /\bexport\b/.test(content)) {
    try {
      return { symbols: await extractTypeScriptSymbols(path, content, limit), symbolSource: 'ast' };
    } catch { /* Continue through the registered providers. */ }
  }

  const language = IS_LITE ? languageFromPath(path) : lspLanguageFromPath(path);
  const id = language && isProviderSupportedLanguage(language) ? language : family;
  const result = await getOrCreateDispatcher().extractSymbols(id, path, content, limit);
  if (result.symbols.length) {
    const symbolSource = result.source === 'lsp' || result.source === 'ast' ? result.source : 'pattern';
    return { symbols: result.symbols.slice(0, limit).map(unifiedToSummary), symbolSource };
  }
  return { symbols: extractPatternSymbols(path, content, limit), symbolSource: 'pattern' };
}

export async function extractProjectMapSymbols(path: string, content: string, maxSymbols = Number.MAX_SAFE_INTEGER) {
  return (await extractGraphSymbols(path, content, maxSymbols, false)).symbols;
}

export async function extractCodeStubs(path: string, content: string, maxStubs = 8) {
  return (await extractProjectMapSymbols(path, content, maxStubs)).map(symbol => symbol.signature);
}

const KIND_LABEL_TO_NUMBER: Record<string, number> = {
  file: 1, module: 2, namespace: 3, package: 4,
  class: 5, method: 6, property: 7, field: 8,
  constructor: 9, enum: 10, interface: 11, function: 12,
  variable: 13, constant: 14, struct: 23, event: 24,
  operator: 25, 'type-parameter': 26, trait: 23, accessor: 6,
  type: 26, protocol: 11, actor: 5, record: 5,
};

function mapSummaryToUnified(symbol: WorkspaceMapSymbolSummary, source: SymbolSource): UnifiedSymbolDefinition {
  return {
    name: symbol.name,
    kind: KIND_LABEL_TO_NUMBER[symbol.kind] ?? 13,
    signature: symbol.signature,
    detail: '',
    line: symbol.line - 1,
    column: 0,
    endColumn: symbol.signature.length,
    containerName: symbol.containerName,
    exported: symbol.exported,
    symbolSource: source,
  };
}

const LSP_KIND_NUMBER_TO_LABEL: Record<number, string> = {
  1: 'file', 2: 'module', 3: 'namespace', 4: 'package',
  5: 'class', 6: 'method', 7: 'property', 8: 'field',
  9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function',
  13: 'variable', 14: 'constant', 23: 'struct', 24: 'event',
  25: 'operator', 26: 'type-parameter',
};

function unifiedToSummary(def: UnifiedSymbolDefinition): WorkspaceMapSymbolSummary {
  return {
    name: def.name,
    kind: LSP_KIND_NUMBER_TO_LABEL[def.kind] ?? 'symbol',
    signature: def.signature,
    line: def.line + 1,
    containerName: def.containerName,
    exported: def.exported,
    async: /\basync\b/.test(def.signature),
  };
}

class LspSymbolProviderAdapter implements SymbolProvider {
  readonly languageId: string;
  readonly providerName = 'lsp-tauri';
  readonly source: SymbolSource = 'lsp';
  readonly capability: ProviderCapability[] = ['symbols', 'definition', 'hover', 'references'];

  constructor(languageId: string) {
    this.languageId = languageId;
  }

  async extractSymbols(path: string, content: string): Promise<UnifiedSymbolDefinition[]> {
    const summaries = await WorkspaceSymbolProvider.extractSymbols(this.languageId, path, content);
    const lines = summaries.some(s => s.symbolSource === 'regex')
      ? maskGraphNonCode(path, content).split(/\r?\n/) : undefined;
    return summaries.filter(s => s.symbolSource !== 'regex' || lines?.[s.line - 1]?.trim())
      .map(s => mapSummaryToUnified(s, s.symbolSource ?? 'lsp'));
  }

  async hover(path: string, content: string, line: number, character: number): Promise<import('@codepapr/core').HoverResult | null> {
    return await WorkspaceSymbolProvider.hover(this.languageId, path, content, line, character);
  }

  async definition(path: string, content: string, line: number, character: number): Promise<import('@codepapr/core').SymbolLocation[]> {
    return await WorkspaceSymbolProvider.definition(this.languageId, path, content, line, character);
  }

  async references(path: string, content: string, line: number, character: number): Promise<import('@codepapr/core').SymbolLocation[]> {
    return await WorkspaceSymbolProvider.references(this.languageId, path, content, line, character);
  }
}

class TypeScriptAstSymbolProvider implements SymbolProvider {
  readonly languageId = 'typescript';
  readonly providerName = 'typescript-ast';
  readonly source: SymbolSource = 'ast';
  readonly capability: ProviderCapability[] = ['symbols'];

  async extractSymbols(path: string, content: string, limit = Number.MAX_SAFE_INTEGER): Promise<UnifiedSymbolDefinition[]> {
    const summaries = await extractTypeScriptSymbols(path, content, limit);
    return summaries.map((s) => mapSummaryToUnified(s, 'ast'));
  }
}

class RegexSymbolProvider implements SymbolProvider {
  readonly languageId: string;
  readonly providerName: string;
  readonly source: SymbolSource = 'regex';
  readonly capability: ProviderCapability[] = ['symbols'];

  constructor(languageId: string) {
    this.languageId = languageId;
    this.providerName = `regex-${languageId}`;
  }

  async extractSymbols(path: string, content: string, limit = Number.MAX_SAFE_INTEGER): Promise<UnifiedSymbolDefinition[]> {
    const summaries = extractPatternSymbols(path, content, limit);
    return summaries.map((s) => mapSummaryToUnified(s, 'regex'));
  }
}

class StructuralAstSymbolProvider implements SymbolProvider {
  readonly languageId: string;
  readonly providerName: string;
  readonly source: SymbolSource = 'ast';
  readonly capability: ProviderCapability[] = ['symbols'];

  constructor(languageId: string) {
    this.languageId = languageId;
    this.providerName = `structural-ast-${languageId}`;
  }

  async extractSymbols(path: string, content: string): Promise<UnifiedSymbolDefinition[]> {
    const symbols = extractStructuralSymbols(path, content);
    return symbols.map(s => mapSummaryToUnified(s, 'ast'));
  }
}

let globalDispatcher: UnifiedSymbolDispatcher | null = null;

function getOrCreateDispatcher(): UnifiedSymbolDispatcher {
  if (globalDispatcher) return globalDispatcher;

  const registry = new SymbolProviderRegistry();

  const LSP_LANGUAGE_IDS = [
    'typescript', 'typescriptreact', 'javascript', 'javascriptreact',
    'python', 'rust', 'go', 'java', 'c', 'cpp', 'csharp',
    'html', 'css', 'scss', 'less', 'json', 'jsonc', 'yaml',
    'shellscript', 'swift', 'ruby', 'php', 'kotlin', 'dart', 'sql', 'markdown',
  ];

  if (!IS_LITE) {
    for (const langId of LSP_LANGUAGE_IDS) {
      registry.register(langId, new LspSymbolProviderAdapter(langId));
    }

    registry.register('typescript', new TypeScriptAstSymbolProvider());
    registry.register('typescriptreact', new TypeScriptAstSymbolProvider());
    registry.register('javascript', new TypeScriptAstSymbolProvider());
    registry.register('javascriptreact', new TypeScriptAstSymbolProvider());
  }

  for (const language of ['python', 'rust', 'go', 'csharp', 'cpp', 'c', 'java', 'swift']) {
    registry.register(language, new StructuralAstSymbolProvider(language));
  }
  for (const language of LSP_LANGUAGE_IDS) {
    registry.register(language, new RegexSymbolProvider(language));
  }

  globalDispatcher = new UnifiedSymbolDispatcher(registry);
  return globalDispatcher;
}

export { getOrCreateDispatcher, unifiedToSummary };
