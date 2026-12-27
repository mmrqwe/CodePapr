import type { WorkspaceHost } from './host';
import type { SymbolConfidence, SymbolSource } from '../unifiedSymbols';
import { relativePathFromFileUri, workspaceFileUri, workspacePathKey } from './fileUri';
import {
  applyWorkspaceEdit, documentPath, failedOperation, isPartialDocument, readEditSource, unavailableOperation,
  type EditSource, type LspPosition, type LspRange, type LspTextEdit, type LspWorkspaceEdit,
  type WorkspaceCodeOperationResult,
} from './languageEdits';
import {
  planProjectGraphRename,
  computeRenameEditsForContent,
  applyRenameEditsToContent,
  identifierAtPosition,
  findSymbolByNameInFile,
  replanProjectGraphRenameForSymbol,
  type ProjectGraphRenameParams,
  type ProjectGraphRenamePlan,
} from './graphQuery';

export type { WorkspaceCodeOperationResult } from './languageEdits';

export interface WorkspaceSymbolLocation {
  relativePath: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

export interface WorkspaceNavigationResult {
  available: boolean;
  locations: WorkspaceSymbolLocation[];
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

export interface WorkspaceLanguagePositionArgs {
  relativePath: string;
  languageId: string;
  line: number;
  column?: number;
}

interface LspCodeAction {
  title?: string;
  kind?: string;
  isPreferred?: boolean;
  disabled?: { reason: string };
  command?: unknown;
  edit?: LspWorkspaceEdit;
}

function toLspPosition(line: number, column?: number): LspPosition {
  return {
    line: Math.max(0, line - 1),
    character: Math.max(0, (column ?? 1) - 1),
  };
}

function normalizeLocations(workspacePath: string, result: unknown): WorkspaceSymbolLocation[] {
  const entries = Array.isArray(result) ? result : result ? [result] : [];
  const locations: WorkspaceSymbolLocation[] = [];
  const seen = new Set<string>();
  const MAX_LOCATIONS = 100;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const candidate = entry as {
      uri?: string;
      range?: LspRange;
      targetUri?: string;
      targetRange?: LspRange;
      targetSelectionRange?: LspRange;
    };
    const uri = candidate.targetUri ?? candidate.uri;
    const range = candidate.targetSelectionRange ?? candidate.targetRange ?? candidate.range;
    const relativePath = relativePathFromFileUri(workspacePath, uri);
    if (!relativePath || !range?.start) {
      continue;
    }

    const location: WorkspaceSymbolLocation = {
      relativePath,
      line: (range.start.line ?? 0) + 1,
      column: (range.start.character ?? 0) + 1,
      endLine: (range.end?.line ?? range.start.line ?? 0) + 1,
      endColumn: (range.end?.character ?? range.start.character ?? 0) + 1,
    };
    const key = `${location.relativePath}:${location.line}:${location.column}:${location.endLine ?? 0}:${location.endColumn ?? 0}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    locations.push(location);
    if (locations.length >= MAX_LOCATIONS) break;
  }

  return locations.sort((left, right) => {
    if (left.relativePath !== right.relativePath) {
      return left.relativePath < right.relativePath ? -1 : 1;
    }
    if (left.line !== right.line) return left.line - right.line;
    return left.column - right.column;
  });
}

const LSP_REQUEST_TIMEOUT_MS = 30_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）。`)), ms);
  });
  // host 层没有取消通道：超时先胜出后底层 LSP 请求仍在运行（由其自身 IPC
  // 超时兜底）。落败的 promise 稍后可能 reject，必须挂 handler，否则成为
  // unhandled rejection。
  promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

async function requestLanguageService<TResult>(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs,
  method: string,
  params: Record<string, unknown>,
  source?: EditSource,
): Promise<TResult | null> {
  if (!host.languageService) {
    throw new Error('当前运行时没有可用的语言服务能力。');
  }

  const file = source ?? await host.readTextFile({ relativePath: args.relativePath, maxBytes: 1_000_000 });

  return await withTimeout(
    host.languageService.request<TResult>({
      relativePath: args.relativePath,
      languageId: args.languageId,
      method,
      content: file.content,
      params: {
        textDocument: { uri: workspaceFileUri(host.workspacePath, args.relativePath) },
        position: toLspPosition(args.line, args.column),
        ...params,
      },
    }),
    LSP_REQUEST_TIMEOUT_MS,
    method,
  );
}

function unavailableNavigation(message: string): WorkspaceNavigationResult {
  return {
    available: false,
    locations: [],
    message,
  };
}

export async function requestWorkspaceSymbolDefinition(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceNavigationResult> {
  if (!host.languageService) {
    return unavailableNavigation('当前运行时没有可用的定义跳转能力。');
  }

  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/definition', {});
    return {
      available: true,
      locations: normalizeLocations(host.workspacePath, result),
    };
  } catch (error) {
    return unavailableNavigation(error instanceof Error ? error.message : '定义跳转失败。');
  }
}

export async function requestWorkspaceSymbolReferences(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs & { includeDeclaration?: boolean }
): Promise<WorkspaceNavigationResult> {
  if (!host.languageService) {
    return unavailableNavigation('当前运行时没有可用的引用查找能力。');
  }

  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/references', {
      context: {
        includeDeclaration: args.includeDeclaration !== false,
      },
    });
    return {
      available: true,
      locations: normalizeLocations(host.workspacePath, result),
    };
  } catch (error) {
    return unavailableNavigation(error instanceof Error ? error.message : '引用查找失败。');
  }
}

export interface WorkspaceHoverResult {
  available: boolean;
  contents?: string;
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

export interface WorkspaceDocumentSymbol {
  name: string;
  kind: string;
  relativePath: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
  containerName?: string;
}

export interface WorkspaceDocumentSymbolResult {
  available: boolean;
  symbols: WorkspaceDocumentSymbol[];
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

export interface WorkspaceSymbolInformation {
  name: string;
  kind: string;
  relativePath: string;
  line: number;
  column: number;
  containerName?: string;
}

export interface WorkspaceSymbolSearchResult {
  available: boolean;
  symbols: WorkspaceSymbolInformation[];
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

export interface WorkspaceCallHierarchyItem {
  name: string;
  kind: string;
  relativePath: string;
  line: number;
  column: number;
}

export interface WorkspaceCallHierarchyPrepareResult {
  available: boolean;
  items: WorkspaceCallHierarchyItem[];
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

export interface WorkspaceCallHierarchyCall {
  name: string;
  relativePath: string;
  line: number;
  column: number;
}

export interface WorkspaceCallHierarchyCallsResult {
  available: boolean;
  calls: WorkspaceCallHierarchyCall[];
  message?: string;
  source?: SymbolSource;
  confidence?: SymbolConfidence;
}

const LSP_SYMBOL_KINDS: Record<number, string> = {
  1: 'File', 2: 'Module', 3: 'Namespace', 4: 'Package', 5: 'Class',
  6: 'Method', 7: 'Property', 8: 'Field', 9: 'Constructor', 10: 'Enum',
  11: 'Interface', 12: 'Function', 13: 'Variable', 14: 'Constant', 15: 'String',
  16: 'Number', 17: 'Boolean', 18: 'Array', 19: 'Object', 20: 'Key',
  21: 'Null', 22: 'EnumMember', 23: 'Struct', 24: 'Event', 25: 'Operator',
  26: 'TypeParameter',
};

function symbolKindName(kind: unknown): string {
  return typeof kind === 'number' ? (LSP_SYMBOL_KINDS[kind] ?? 'Unknown') : 'Unknown';
}

function normalizeMarkedString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'value' in value) {
    const inner = (value as { value?: unknown }).value;
    return typeof inner === 'string' ? inner : '';
  }
  return '';
}

function normalizeHoverContents(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const contents = (result as { contents?: unknown }).contents;
  if (contents == null) return undefined;
  if (typeof contents === 'string') return contents;
  if (Array.isArray(contents)) {
    const joined = contents.map((entry) => normalizeMarkedString(entry)).filter(Boolean).join('\n\n');
    return joined || undefined;
  }
  const single = normalizeMarkedString(contents);
  return single || undefined;
}

function normalizeDocumentSymbols(
  workspacePath: string,
  result: unknown,
  relativePath: string
): WorkspaceDocumentSymbol[] {
  const symbols: WorkspaceDocumentSymbol[] = [];
  const MAX_SYMBOLS = 500;

  const walk = (entries: unknown[], containerName?: string): void => {
    for (const entry of entries) {
      if (symbols.length >= MAX_SYMBOLS) return;
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as {
        name?: unknown;
        kind?: unknown;
        range?: LspRange;
        selectionRange?: LspRange;
        location?: { uri?: string; range?: LspRange };
        containerName?: unknown;
        children?: unknown;
      };

      if (candidate.range && candidate.name != null) {
        const selection = candidate.selectionRange ?? candidate.range;
        symbols.push({
          name: String(candidate.name),
          kind: symbolKindName(candidate.kind),
          relativePath,
          line: (selection.start.line ?? 0) + 1,
          column: (selection.start.character ?? 0) + 1,
          endLine: (candidate.range.end?.line ?? selection.start.line ?? 0) + 1,
          endColumn: (candidate.range.end?.character ?? selection.start.character ?? 0) + 1,
          ...(containerName ? { containerName } : {}),
        });
        if (Array.isArray(candidate.children) && candidate.children.length > 0) {
          walk(candidate.children, String(candidate.name));
        }
      } else if (candidate.location && candidate.name != null) {
        const resolved = relativePathFromFileUri(workspacePath, candidate.location.uri) ?? relativePath;
        symbols.push({
          name: String(candidate.name),
          kind: symbolKindName(candidate.kind),
          relativePath: resolved,
          line: (candidate.location.range?.start.line ?? 0) + 1,
          column: (candidate.location.range?.start.character ?? 0) + 1,
          ...(typeof candidate.containerName === 'string' && candidate.containerName
            ? { containerName: candidate.containerName }
            : {}),
        });
      }
    }
  };

  if (Array.isArray(result)) walk(result);
  return symbols;
}

function normalizeWorkspaceSymbols(workspacePath: string, result: unknown): WorkspaceSymbolInformation[] {
  const symbols: WorkspaceSymbolInformation[] = [];
  const MAX_SYMBOLS = 100;
  if (!Array.isArray(result)) return symbols;

  for (const entry of result) {
    if (symbols.length >= MAX_SYMBOLS) break;
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      name?: unknown;
      kind?: unknown;
      containerName?: unknown;
      location?: { uri?: string; range?: LspRange };
    };
    const relativePath = relativePathFromFileUri(workspacePath, candidate.location?.uri);
    if (!relativePath) continue;
    symbols.push({
      name: String(candidate.name ?? ''),
      kind: symbolKindName(candidate.kind),
      relativePath,
      line: (candidate.location?.range?.start.line ?? 0) + 1,
      column: (candidate.location?.range?.start.character ?? 0) + 1,
      ...(typeof candidate.containerName === 'string' && candidate.containerName
        ? { containerName: candidate.containerName }
        : {}),
    });
  }
  return symbols;
}

function normalizeCallHierarchyItems(workspacePath: string, result: unknown): WorkspaceCallHierarchyItem[] {
  const items: WorkspaceCallHierarchyItem[] = [];
  if (!Array.isArray(result)) return items;

  for (const entry of result) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as {
      name?: unknown;
      kind?: unknown;
      uri?: string;
      range?: LspRange;
      selectionRange?: LspRange;
    };
    const relativePath = relativePathFromFileUri(workspacePath, candidate.uri);
    if (!relativePath) continue;
    const selection = candidate.selectionRange ?? candidate.range;
    items.push({
      name: String(candidate.name ?? ''),
      kind: symbolKindName(candidate.kind),
      relativePath,
      line: (selection?.start.line ?? 0) + 1,
      column: (selection?.start.character ?? 0) + 1,
    });
  }
  return items;
}

function normalizeCallHierarchyCalls(
  workspacePath: string,
  result: unknown,
  itemKey: 'from' | 'to'
): WorkspaceCallHierarchyCall[] {
  const calls: WorkspaceCallHierarchyCall[] = [];
  const MAX_CALLS = 100;
  if (!Array.isArray(result)) return calls;

  for (const entry of result) {
    if (calls.length >= MAX_CALLS) break;
    if (!entry || typeof entry !== 'object') continue;
    const item = (entry as Record<string, unknown>)[itemKey] as
      | { name?: unknown; uri?: string; range?: LspRange; selectionRange?: LspRange }
      | undefined;
    if (!item) continue;
    const relativePath = relativePathFromFileUri(workspacePath, item.uri);
    if (!relativePath) continue;
    const selection = item.selectionRange ?? item.range;
    calls.push({
      name: String(item.name ?? ''),
      relativePath,
      line: (selection?.start.line ?? 0) + 1,
      column: (selection?.start.character ?? 0) + 1,
    });
  }
  return calls;
}

export async function requestWorkspaceHover(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceHoverResult> {
  if (!host.languageService) {
    return { available: false, message: '当前运行时没有可用的 hover 能力。' };
  }
  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/hover', {});
    const contents = normalizeHoverContents(result);
    if (contents == null) {
      return { available: true, message: '该位置没有 hover 信息。' };
    }
    return { available: true, contents };
  } catch (error) {
    return { available: false, message: error instanceof Error ? error.message : 'hover 查询失败。' };
  }
}

export async function requestWorkspaceDocumentSymbol(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceDocumentSymbolResult> {
  if (!host.languageService) {
    return { available: false, symbols: [], message: '当前运行时没有可用的符号大纲能力。' };
  }
  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/documentSymbol', {});
    return {
      available: true,
      symbols: normalizeDocumentSymbols(host.workspacePath, result, args.relativePath),
    };
  } catch (error) {
    return { available: false, symbols: [], message: error instanceof Error ? error.message : '符号大纲获取失败。' };
  }
}

export async function requestWorkspaceSymbol(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs & { query?: string }
): Promise<WorkspaceSymbolSearchResult> {
  if (!host.languageService) {
    return { available: false, symbols: [], message: '当前运行时没有可用的工作区符号检索能力。' };
  }
  try {
    const result = await requestLanguageService<unknown>(host, args, 'workspace/symbol', {
      query: args.query ?? '',
    });
    return { available: true, symbols: normalizeWorkspaceSymbols(host.workspacePath, result) };
  } catch (error) {
    return { available: false, symbols: [], message: error instanceof Error ? error.message : '工作区符号检索失败。' };
  }
}

export async function requestWorkspaceImplementation(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceNavigationResult> {
  if (!host.languageService) {
    return unavailableNavigation('当前运行时没有可用的实现跳转能力。');
  }
  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/implementation', {});
    return { available: true, locations: normalizeLocations(host.workspacePath, result) };
  } catch (error) {
    return unavailableNavigation(error instanceof Error ? error.message : '实现跳转失败。');
  }
}

export async function requestWorkspacePrepareCallHierarchy(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceCallHierarchyPrepareResult> {
  if (!host.languageService) {
    return { available: false, items: [], message: '当前运行时没有可用的调用层级能力。' };
  }
  try {
    const result = await requestLanguageService<unknown>(host, args, 'textDocument/prepareCallHierarchy', {});
    return { available: true, items: normalizeCallHierarchyItems(host.workspacePath, result) };
  } catch (error) {
    return { available: false, items: [], message: error instanceof Error ? error.message : '调用层级准备失败。' };
  }
}

async function requestCallHierarchyCalls(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs,
  direction: 'incomingCalls' | 'outgoingCalls'
): Promise<WorkspaceCallHierarchyCallsResult> {
  const label = direction === 'incomingCalls' ? '入调用' : '出调用';
  if (!host.languageService) {
    return { available: false, calls: [], message: '当前运行时没有可用的调用层级能力。' };
  }
  try {
    const prepared = await requestLanguageService<unknown>(host, args, 'textDocument/prepareCallHierarchy', {});
    const rawItems = Array.isArray(prepared) ? prepared : prepared ? [prepared] : [];
    const item = rawItems[0];
    if (!item || typeof item !== 'object') {
      return { available: true, calls: [], message: '该位置没有可用的调用层级项。' };
    }
    const result = await withTimeout(
      host.languageService.request<unknown>({
        relativePath: args.relativePath,
        languageId: args.languageId,
        method: `callHierarchy/${direction}`,
        params: { item },
      }),
      LSP_REQUEST_TIMEOUT_MS,
      `callHierarchy/${direction}`,
    );
    return {
      available: true,
      calls: normalizeCallHierarchyCalls(host.workspacePath, result, direction === 'incomingCalls' ? 'from' : 'to'),
    };
  } catch (error) {
    return { available: false, calls: [], message: error instanceof Error ? error.message : `${label}查询失败。` };
  }
}

export async function requestWorkspaceIncomingCalls(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceCallHierarchyCallsResult> {
  return requestCallHierarchyCalls(host, args, 'incomingCalls');
}

export async function requestWorkspaceOutgoingCalls(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceCallHierarchyCallsResult> {
  return requestCallHierarchyCalls(host, args, 'outgoingCalls');
}

function buildCodeActionRange(args: WorkspaceLanguagePositionArgs): { range: LspRange } {
  const position = toLspPosition(args.line, args.column);
  return {
    range: {
      start: position,
      end: position,
    },
  };
}

function chooseCodeAction(actions: readonly LspCodeAction[], options: {
  title?: string;
  kind?: string;
  preferredOnly?: boolean;
}): LspCodeAction | null {
  const desiredTitle = options.title?.trim().toLowerCase();
  const desiredKind = options.kind?.trim().toLowerCase();
  const matches = actions.filter((action) => {
    if (!action?.edit || action.disabled) {
      return false;
    }
    if (options.preferredOnly === true && action.isPreferred !== true) {
      return false;
    }
    if (desiredTitle && action.title?.trim().toLowerCase() !== desiredTitle) {
      return false;
    }
    const kind = action.kind?.trim().toLowerCase();
    if (desiredKind && kind !== desiredKind && !kind?.startsWith(desiredKind + '.')) {
      return false;
    }
    return true;
  });

  if (matches.length === 0) {
    return null;
  }
  return matches.find((action) => action.isPreferred) ?? matches[0];
}

async function requestEdit<TResult>(
  host: WorkspaceHost, args: WorkspaceLanguagePositionArgs, method: string, params: Record<string, unknown>,
): Promise<{ source: EditSource; result: TResult | null } | WorkspaceCodeOperationResult> {
  const relativePath = documentPath(host.workspacePath, args.relativePath);
  if (!relativePath) return failedOperation('请指定工作区内的文件。', args.relativePath);
  try {
    const source = await readEditSource(host, relativePath);
    const result = await requestLanguageService<TResult>(host, { ...args, relativePath }, method, params, source);
    return { source, result };
  } catch (error) {
    return failedOperation(error instanceof Error ? error.message : String(error), relativePath);
  }
}

export async function performWorkspaceRename(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs & { newName: string }
): Promise<WorkspaceCodeOperationResult> {
  if (!host.languageService) return unavailableOperation('当前运行时没有可用的重命名能力。');

  const response = await requestEdit<LspWorkspaceEdit>(host, args, 'textDocument/rename', { newName: args.newName });
  if ('ok' in response) return response;
  const applied = await applyWorkspaceEdit(host, response.source, response.result);
  return applied.ok ? { ...applied, message: `已重命名符号为 ${args.newName}。` } : applied;
}

export async function performWorkspaceFormatFiles(
  host: WorkspaceHost,
  files: Array<{ relativePath: string; languageId: string }>,
  options: { tabSize?: number; insertSpaces?: boolean } = {}
): Promise<WorkspaceCodeOperationResult> {
  if (!host.languageService) return unavailableOperation('当前运行时没有可用的格式化能力。');
  if (!host.writeTextFile) return unavailableOperation('当前运行时没有可用的文件写入能力。');

  const changedFiles: string[] = [];
  const failures: string[] = [];
  const failedFiles: string[] = [];
  const seen = new Set<string>();
  let appliedEdits = 0;
  for (const file of files) {
    const relativePath = documentPath(host.workspacePath, file.relativePath) ?? file.relativePath;
    const key = workspacePathKey(host.workspacePath, relativePath);
    if (seen.has(key)) continue;
    seen.add(key);
    const response = await requestEdit<LspTextEdit[]>(host, { ...file, line: 1 }, 'textDocument/formatting', {
      options: { tabSize: options.tabSize ?? 2, insertSpaces: options.insertSpaces ?? true },
    });
    const applied = 'ok' in response ? response : await applyWorkspaceEdit(host, response.source, {
      changes: { [workspaceFileUri(host.workspacePath, response.source.relativePath)]: response.result ?? [] },
    });
    changedFiles.push(...applied.changedFiles);
    appliedEdits += applied.appliedEdits;
    if (applied.failedFiles?.length) {
      failedFiles.push(...applied.failedFiles);
      failures.push(`${relativePath}: ${applied.message}`);
    }
  }

  const summary = changedFiles.length || failures.length ? `已格式化 ${changedFiles.length} 个文件。` : '没有需要格式化的改动。';
  return {
    available: true,
    ok: changedFiles.length > 0 && !failures.length,
    changedFiles,
    appliedEdits,
    message: failures.length ? `${summary}格式化失败：${failures.join('；')}` : summary,
    ...(failedFiles.length ? { failedFiles } : {}),
  };
}

export async function performWorkspaceOrganizeImports(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceCodeOperationResult> {
  const applied = await performWorkspaceApplyCodeAction(host, { ...args, kind: 'source.organizeImports' });
  return applied.ok ? { ...applied, message: `已整理导入：${applied.actionTitle ?? 'source.organizeImports'}` } : applied;
}

export async function performWorkspaceApplyCodeAction(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs & {
    title?: string;
    kind?: string;
    preferredOnly?: boolean;
  }
): Promise<WorkspaceCodeOperationResult> {
  if (!host.languageService) return unavailableOperation('当前运行时没有可用的代码动作能力。');

  const response = await requestEdit<LspCodeAction[]>(host, args, 'textDocument/codeAction', {
    ...buildCodeActionRange(args),
    context: { diagnostics: [], ...(args.kind ? { only: [args.kind] } : {}) },
  });
  if ('ok' in response) return response;
  const action = Array.isArray(response.result) ? chooseCodeAction(response.result, args) : null;
  if (!action?.edit) return failedOperation('没有找到匹配的可应用代码动作。');
  if (action.command) return failedOperation('此代码动作还需执行语言服务命令，未应用任何改动。');

  const result = await applyWorkspaceEdit(host, response.source, action.edit);
  return {
    ...result,
    actionTitle: action.title,
    message: result.ok ? `已应用代码动作：${action.title ?? action.kind ?? 'unnamed action'}` : result.message,
  };
}

export async function performWorkspaceFixDiagnostics(
  host: WorkspaceHost,
  args: WorkspaceLanguagePositionArgs
): Promise<WorkspaceCodeOperationResult> {
  // chooseCodeAction 已在同一批候选里优先选择 preferred，失败后不能再发一遍相同写请求。
  return performWorkspaceApplyCodeAction(host, { ...args, kind: 'quickfix' });
}

export async function performProjectGraphRename(
  host: WorkspaceHost,
  args: ProjectGraphRenameParams,
): Promise<WorkspaceCodeOperationResult> {
  let plan: ProjectGraphRenamePlan = planProjectGraphRename(args);

  if (!plan.symbol) {
    return { available: true, ok: false, changedFiles: [], appliedEdits: 0, message: '未找到要重命名的符号。' };
  }

  // 图兜底只能按「声明行 ≤ 目标行」解析且忽略列号：在函数体内的用法位置
  // 重命名会解析到外层函数。必须用该位置上的真实标识符核对：不匹配时重新
  // 解析到图中同名符号，解析不到就拒绝——绝不做错标识符的全局文本替换。
  if (host.readTextFile) {
    const sourceRead = await host.readTextFile({
      relativePath: args.relativePath,
      maxBytes: 1_000_000,
    });
    if (isPartialDocument(sourceRead)) {
      return {
        available: true, ok: false, changedFiles: [], appliedEdits: 0,
        message: '源文件读取被截断或带行号，无法确认重命名位置，已跳过。',
      };
    }
    const identifier = identifierAtPosition(sourceRead.content ?? '', args.line, args.character, args.relativePath);
    if (!identifier) {
      return {
        available: true, ok: false, changedFiles: [], appliedEdits: 0,
        message: `位置 (${args.line}, ${args.character}) 不在任何标识符上，无法重命名。请提供符号所在的精确行列号。`,
      };
    }
    if (identifier !== plan.oldName) {
      const corrected = findSymbolByNameInFile(args.graph, args.relativePath, identifier);
      if (!corrected) {
        return {
          available: true, ok: false, changedFiles: [], appliedEdits: 0,
          message: `拒绝重命名：按行解析到符号 "${plan.oldName}"，但该位置的实际标识符是 "${identifier}"。请提供精确的行列号。`,
        };
      }
      plan = replanProjectGraphRenameForSymbol(args.graph, corrected);
    }
  }

  if (plan.targetFiles.length === 0) {
    return { available: true, ok: false, changedFiles: [], appliedEdits: 0, message: '未找到该符号的引用位置。' };
  }
  if (!host.writeTextFile) {
    return { available: true, ok: false, changedFiles: [], appliedEdits: 0, message: '当前运行时没有可用的文件写入能力。' };
  }

  const changedFiles: string[] = [];
  const skippedFiles: string[] = [];
  let appliedEdits = 0;

  for (const relativePath of plan.targetFiles) {
    const readResult = await host.readTextFile({ relativePath, maxBytes: 1_000_000 });
    if (isPartialDocument(readResult)) {
      skippedFiles.push(relativePath);
      continue;
    }
    const content = readResult.content;
    if (!content) continue;
    const edits = computeRenameEditsForContent(content, plan.oldName, args.newName, relativePath);
    if (edits.length === 0) continue;
    const next = applyRenameEditsToContent(content, edits);
    if (next === content) continue;
    await host.writeTextFile({ relativePath, content: next });
    changedFiles.push(relativePath);
    appliedEdits += edits.length;
  }

  const skippedNote = skippedFiles.length > 0
    ? `（跳过 ${skippedFiles.length} 个读取被截断或带行号的文件：${skippedFiles.join('、')}）`
    : '';

  return {
    available: true,
    ok: changedFiles.length > 0,
    changedFiles,
    appliedEdits,
    message: changedFiles.length > 0
      ? `已将 ${changedFiles.length} 个文件中的符号重命名为 ${args.newName}（${appliedEdits} 处引用）。${skippedNote}`
      : `没有可安全重命名的文件。${skippedNote}`,
  };
}
