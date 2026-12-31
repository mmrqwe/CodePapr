import { lspLanguageFromPath } from './editorLanguage';
import { IS_LITE } from '../buildFlavor';
import { isLspFamilyEnabled } from './lspFamilies';
import type { MonacoExternalMarker } from '@codepapr/editor';
import { relativePathFromFileUri, workspaceFileUri } from '@codepapr/core';
import { yieldToMainThread } from './taskScheduling';

interface ReadFileResult {
  path: string;
  content: string;
  bytes: number;
  truncatedByBytes?: boolean;
  truncatedByRange?: boolean;
  locationLine?: number | null;
}

interface LspPosition {
  line?: number;
  character?: number;
}

interface LspRange {
  start?: LspPosition;
  end?: LspPosition;
}

interface LspDiagnostic {
  range?: LspRange;
  severity?: number;
  message?: string;
  source?: string;
}

interface LspPublishDiagnostics {
  uri?: string;
  diagnostics?: LspDiagnostic[];
}

export interface LspServerDetails {
  languageId: string;
  serverFamily: string;
  running: boolean;
  command: string;
  toolOrigin?: string;
  toolSource?: string;
  toolLabel?: string;
  managedCachePath?: string | null;
  pid: number | null;
  openDocuments: number;
  stderrTail: string[];
}

interface LspOpenDocumentResponse {
  message: {
    opened?: boolean;
    diagnostics?: LspPublishDiagnostics[];
    workspaceDiagnostics?: LspPublishDiagnostics[];
    server?: LspServerDetails;
  };
}

interface LspRequestEnvelope<T> {
  message: {
    result?: T;
  };
}

export interface LanguageIntelligenceSnapshot {
  workspacePath: string;
  relativePath: string;
  languageId: string;
  status: 'analyzing' | 'ready' | 'unavailable';
  diagnostics: number;
  detail: string;
  markers: MonacoExternalMarker[];
  server: LspServerDetails | null;
  symbolCount: number;
  updatedAt: number;
}

type InvokeLike = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
type LanguageIntelligenceListener = (snapshot: LanguageIntelligenceSnapshot) => void;

const LANGUAGE_INTELLIGENCE_MAX_BYTES = 300_000;
const LANGUAGE_INTELLIGENCE_DEFAULT_LIMIT = 24;
const LANGUAGE_INTELLIGENCE_INTER_TASK_DELAY_MS = 90;
export const LANGUAGE_INTELLIGENCE_DIAGNOSTIC_POLL_DELAYS_MS = [400, 1200] as const;
type CachedSnapshot = LanguageIntelligenceSnapshot & { diagnosticsOnly?: boolean };
const languageIntelligenceCache = new Map<string, CachedSnapshot>();
// 一个文档的诊断轮询会延续到下一轮更新之后。只有最新版本可以发布结果。
const documentVersions = new Map<string, number>();
const languageIntelligenceListeners = new Set<LanguageIntelligenceListener>();
const workspaceGenerations = new Map<string, number>();

interface WorkspaceLanguageQueueState {
  invoke: InvokeLike;
  paths: string[];
  enqueued: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
}

const workspaceLanguageQueues = new Map<string, WorkspaceLanguageQueueState>();

let lspDocumentVersion = 1;

function nextLspDocumentVersion(): number {
  const version = lspDocumentVersion;
  lspDocumentVersion += 1;
  return version;
}

function cacheKey(workspacePath: string, relativePath: string): string {
  return `${workspacePath}\u0000${relativePath}`;
}

function generationForWorkspace(workspacePath: string): number {
  return workspaceGenerations.get(workspacePath) ?? 0;
}

function normalizePath(path: string): string {
  return path.trim().replace(/^\.\//, '').replace(/\\/g, '/');
}

function getOrCreateWorkspaceQueue(workspacePath: string, invoke: InvokeLike): WorkspaceLanguageQueueState {
  const existing = workspaceLanguageQueues.get(workspacePath);
  if (existing) {
    existing.invoke = invoke;
    return existing;
  }

  const next: WorkspaceLanguageQueueState = {
    invoke,
    paths: [],
    enqueued: new Set<string>(),
    timer: null,
    running: false,
  };
  workspaceLanguageQueues.set(workspacePath, next);
  return next;
}

function dropWorkspaceQueueIfIdle(workspacePath: string): void {
  const queue = workspaceLanguageQueues.get(workspacePath);
  if (!queue) {
    return;
  }

  if (!queue.running && queue.timer === null && queue.paths.length === 0) {
    workspaceLanguageQueues.delete(workspacePath);
  }
}

function enqueueWorkspacePath(queue: WorkspaceLanguageQueueState, relativePath: string): void {
  if (queue.enqueued.has(relativePath)) {
    return;
  }
  queue.paths.push(relativePath);
  queue.enqueued.add(relativePath);
}

function processWorkspaceQueue(workspacePath: string): void {
  const queue = workspaceLanguageQueues.get(workspacePath);
  if (!queue || queue.running) {
    return;
  }

  const relativePath = queue.paths.shift();
  if (!relativePath) {
    dropWorkspaceQueueIfIdle(workspacePath);
    return;
  }

  queue.enqueued.delete(relativePath);
  const languageId = lspLanguageFromPath(relativePath);
  if (!languageId) {
    queue.timer = setTimeout(() => {
      queue.timer = null;
      processWorkspaceQueue(workspacePath);
    }, 0);
    return;
  }

  const generation = generationForWorkspace(workspacePath);
  queue.running = true;

  void refreshLanguageIntelligenceForFile({
    invoke: queue.invoke, workspacePath, relativePath, languageId, generation,
  }).finally(async () => {
    queue.running = false;
    await yieldToMainThread();
    if (workspaceLanguageQueues.get(workspacePath) !== queue || queue.timer) return;
    queue.timer = setTimeout(() => {
      queue.timer = null;
      processWorkspaceQueue(workspacePath);
    }, LANGUAGE_INTELLIGENCE_INTER_TASK_DELAY_MS);
  });
}

function diagnosticsForRelativePath(
  diagnosticsByUri: Record<string, { diagnostics?: unknown[] }> | undefined,
  workspacePath: string,
  relativePath: string,
): LspDiagnostic[] {
  if (!diagnosticsByUri) {
    return [];
  }
  const expectedUri = workspaceFileUri(workspacePath, relativePath);
  const exact = diagnosticsByUri[expectedUri];
  if (exact) {
    return (exact.diagnostics ?? []) as LspDiagnostic[];
  }
  for (const [uri, payload] of Object.entries(diagnosticsByUri)) {
    if (relativePathFromFileUri(workspacePath, uri) === relativePath) {
      return (payload.diagnostics ?? []) as LspDiagnostic[];
    }
  }
  return [];
}

function latestLspDiagnostics(response: LspOpenDocumentResponse): LspDiagnostic[] {
  const notifications = response.message.diagnostics ?? [];
  if (notifications.length === 0) {
    return [];
  }
  return notifications[notifications.length - 1]?.diagnostics ?? [];
}

function toMarkerSeverity(severity: number | undefined): MonacoExternalMarker['severity'] {
  switch (severity) {
    case 1:
      return 'error';
    case 2:
      return 'warning';
    case 3:
      return 'info';
    case 4:
      return 'hint';
    default:
      return 'info';
  }
}

function diagnosticsToMarkers(diagnostics: readonly LspDiagnostic[]): MonacoExternalMarker[] {
  return diagnostics.map((diagnostic) => {
    const startLineNumber = Math.max((diagnostic.range?.start?.line ?? 0) + 1, 1);
    const startColumn = Math.max((diagnostic.range?.start?.character ?? 0) + 1, 1);
    const endLineNumber = Math.max((diagnostic.range?.end?.line ?? startLineNumber - 1) + 1, startLineNumber);
    const endColumn = Math.max((diagnostic.range?.end?.character ?? startColumn) + 1, startColumn + 1);
    return {
      severity: toMarkerSeverity(diagnostic.severity),
      message: diagnostic.message ?? 'LSP diagnostic',
      startLineNumber,
      startColumn,
      endLineNumber,
      endColumn,
      source: diagnostic.source ?? 'LSP',
    };
  });
}

function lspDiagnosticsToMarkers(response: LspOpenDocumentResponse): MonacoExternalMarker[] {
  return diagnosticsToMarkers(latestLspDiagnostics(response));
}

function publishWorkspaceDiagnostics(params: {
  response: LspOpenDocumentResponse;
  workspacePath: string;
  currentRelativePath: string;
  currentLanguageId: string;
  server: LspServerDetails | null;
  version: number;
}): void {
  const diagnostics = params.response.message.workspaceDiagnostics ?? [];
  if (diagnostics.length === 0) {
    return;
  }

  for (const item of diagnostics) {
    const relativePath = relativePathFromFileUri(params.workspacePath, item.uri);
    if (!relativePath || relativePath === params.currentRelativePath) {
      continue;
    }
    const key = cacheKey(params.workspacePath, relativePath);
    if ((documentVersions.get(key) ?? 0) > params.version) continue;

    const languageId = lspLanguageFromPath(relativePath) ?? params.currentLanguageId;
    const existing = languageIntelligenceCache.get(key);
    const markers = diagnosticsToMarkers(item.diagnostics ?? []);
    publishSnapshot({
      workspacePath: params.workspacePath,
      relativePath,
      languageId,
      status: 'ready',
      // 其他文件推送的诊断可立即展示，但首次选中文件仍需打开文档以支持导航。
      diagnosticsOnly: !existing || existing.status !== 'ready' || existing.diagnosticsOnly,
      diagnostics: markers.length,
      detail: '',
      markers,
      server: params.server,
      symbolCount: existing?.symbolCount ?? 0,
      updatedAt: Date.now(),
    });
  }
}

function publishSnapshot(snapshot: CachedSnapshot): void {
  languageIntelligenceCache.set(cacheKey(snapshot.workspacePath, snapshot.relativePath), snapshot);
  for (const listener of languageIntelligenceListeners) {
    listener(snapshot);
  }
}

function isCurrentWorkspaceGeneration(workspacePath: string, generation: number): boolean {
  return generationForWorkspace(workspacePath) === generation;
}

async function requestDocumentSymbols(params: {
  invoke: InvokeLike;
  workspacePath: string;
  relativePath: string;
  languageId: string;
}): Promise<number> {
  try {
    const response = await params.invoke<LspRequestEnvelope<unknown>>('lsp_request', {
      workspacePath: params.workspacePath,
      languageId: params.languageId,
      method: 'textDocument/documentSymbol',
      params: {
        textDocument: { uri: workspaceFileUri(params.workspacePath, params.relativePath) },
      },
    });
    return Array.isArray(response.message.result) ? response.message.result.length : 0;
  } catch {
    return 0;
  }
}

async function refreshLanguageIntelligenceForFile(params: {
  invoke: InvokeLike;
  workspacePath: string;
  relativePath: string;
  languageId: string;
  generation: number;
}): Promise<void> {
  const { invoke, workspacePath, relativePath, languageId, generation } = params;
  if (!isCurrentWorkspaceGeneration(workspacePath, generation)) {
    return;
  }

  const key = cacheKey(workspacePath, relativePath);
  const version = nextLspDocumentVersion();
  documentVersions.set(key, version);
  const current = () => documentVersions.get(key) === version && isCurrentWorkspaceGeneration(workspacePath, generation);
  publishSnapshot({
    workspacePath,
    relativePath,
    languageId,
    status: 'analyzing',
    diagnostics: 0,
    detail: '',
    markers: [],
    server: null,
    symbolCount: 0,
    updatedAt: Date.now(),
  });

  try {
    const file = await invoke<ReadFileResult>('read_text_file', {
      workspacePath,
      relativePath,
      maxBytes: LANGUAGE_INTELLIGENCE_MAX_BYTES,
    });
    if (!current()) return;
    if (typeof file?.content !== 'string' || file.truncatedByBytes || file.truncatedByRange ||
        file.locationLine != null || file.bytes > LANGUAGE_INTELLIGENCE_MAX_BYTES) {
      throw new Error('Incomplete file. Language analysis skipped.');
    }

    const opened = await invoke<LspOpenDocumentResponse>('lsp_open_document', {
      workspacePath,
      languageId,
      relativePath,
      content: file.content,
      version,
    });
    if (!current()) return;

    const symbolCount = await requestDocumentSymbols({
      invoke,
      workspacePath,
      relativePath,
      languageId,
    });
    if (!current()) return;

    const publishResult = (diags: LspPublishDiagnostics[], workspaceDiags: LspPublishDiagnostics[]) => {
      if (!current()) return;
      const response = { message: { diagnostics: diags, workspaceDiagnostics: workspaceDiags } } as LspOpenDocumentResponse;
      const markers = lspDiagnosticsToMarkers(response);
      publishWorkspaceDiagnostics({
        response,
        workspacePath,
        currentRelativePath: relativePath,
        currentLanguageId: languageId,
        version,
        server: opened.message.server ?? null,
      });
      publishSnapshot({
        workspacePath,
        relativePath,
        languageId,
        status: 'ready',
        diagnostics: markers.length,
        detail: '',
        markers,
        server: opened.message.server ?? null,
        symbolCount,
        updatedAt: Date.now(),
      });
    };

    publishResult(opened.message.diagnostics ?? [], opened.message.workspaceDiagnostics ?? []);

    void (async () => {
      for (const delay of LANGUAGE_INTELLIGENCE_DIAGNOSTIC_POLL_DELAYS_MS) {
        await new Promise((r) => setTimeout(r, delay));
        if (!current()) return;
        try {
          const result = await invoke<{ diagnostics: Record<string, { diagnostics?: unknown[] }> }>('lsp_get_diagnostics', {
            workspacePath,
            languageId,
          });
          if (!current()) return;
          const currentDiags = diagnosticsForRelativePath(result.diagnostics, workspacePath, relativePath);
          const workspaceDiags: LspPublishDiagnostics[] = Object.entries(result.diagnostics ?? {}).map(([uri, d]) => ({
            uri,
            diagnostics: (d.diagnostics ?? []) as LspDiagnostic[],
          }));
          publishResult([
            { uri: workspaceFileUri(workspacePath, relativePath), diagnostics: currentDiags },
          ], workspaceDiags);
          if (currentDiags.length > 0) return;
        } catch {
          return;
        }
      }
    })();
  } catch (error) {
    if (!current()) return;
    publishSnapshot({
      workspacePath,
      relativePath,
      languageId,
      status: 'unavailable',
      diagnostics: 0,
      detail: error instanceof Error ? error.message : String(error),
      markers: [],
      server: null,
      symbolCount: 0,
      updatedAt: Date.now(),
    });
  }
}

export function getCachedLanguageIntelligence(
  workspacePath: string,
  relativePath: string
): LanguageIntelligenceSnapshot | null {
  return languageIntelligenceCache.get(cacheKey(workspacePath, relativePath)) ?? null;
}

export function subscribeLanguageIntelligence(
  listener: LanguageIntelligenceListener
): () => void {
  languageIntelligenceListeners.add(listener);
  return () => {
    languageIntelligenceListeners.delete(listener);
  };
}

export function clearLanguageIntelligenceWorkspace(workspacePath: string): void {
  if (!workspacePath) {
    return;
  }
  workspaceGenerations.set(workspacePath, generationForWorkspace(workspacePath) + 1);
  const prefix = `${workspacePath}\u0000`;
  for (const key of languageIntelligenceCache.keys()) {
    if (key.startsWith(prefix)) {
      languageIntelligenceCache.delete(key);
    }
  }
  for (const key of documentVersions.keys()) {
    if (key.startsWith(prefix)) {
      documentVersions.delete(key);
    }
  }
  const queue = workspaceLanguageQueues.get(workspacePath);
  if (queue?.timer) {
    clearTimeout(queue.timer);
  }
  workspaceLanguageQueues.delete(workspacePath);
}

function invalidateDocument(key: string): void {
  languageIntelligenceCache.delete(key);
  documentVersions.set(key, nextLspDocumentVersion());
}

export function clearLanguageIntelligencePaths(workspacePath: string, paths: readonly string[]): void {
  for (const path of paths) {
    const relativePath = normalizePath(path);
    if (relativePath && lspLanguageFromPath(relativePath)) {
      invalidateDocument(cacheKey(workspacePath, relativePath));
    }
  }
}

export function scheduleLanguageIntelligenceRefresh(params: {
  invoke: InvokeLike;
  workspacePath: string;
  paths: readonly string[];
  delayMs?: number;
  maxFiles?: number;
  force?: boolean;
  disabledFamilies?: readonly string[];
}): void {
  if (!IS_LITE) scheduleRefresh(params);
}

function scheduleRefresh(params: Parameters<typeof scheduleLanguageIntelligenceRefresh>[0]): void {
  const workspacePath = params.workspacePath.trim();
  if (!workspacePath) {
    return;
  }

  const seen = new Set<string>();
  const generation = generationForWorkspace(workspacePath);
  const maxFiles = params.maxFiles ?? LANGUAGE_INTELLIGENCE_DEFAULT_LIMIT;
  const delayMs = params.delayMs ?? 0;
  const paths = params.paths
    .map(normalizePath)
    .filter((path) => {
      if (!path || seen.has(path)) {
        return false;
      }
      seen.add(path);
      const languageId = lspLanguageFromPath(path);
      return !!languageId && isLspFamilyEnabled(params.disabledFamilies, languageId);
    })
    .slice(0, maxFiles);

  if (paths.length === 0) {
    return;
  }

  const queue = getOrCreateWorkspaceQueue(workspacePath, params.invoke);

  for (const relativePath of paths) {
    const languageId = lspLanguageFromPath(relativePath);
    if (!languageId) {
      continue;
    }

    const key = cacheKey(workspacePath, relativePath);
    const cached = languageIntelligenceCache.get(key);
    if (!params.force && ((cached && !cached.diagnosticsOnly) || queue.enqueued.has(relativePath))) continue;
    if (params.force) invalidateDocument(key);

    enqueueWorkspacePath(queue, relativePath);
  }

  if (!isCurrentWorkspaceGeneration(workspacePath, generation)) {
    return;
  }

  if (queue.timer) {
    return;
  }

  queue.timer = setTimeout(() => {
    queue.timer = null;
    processWorkspaceQueue(workspacePath);
  }, delayMs);
}
