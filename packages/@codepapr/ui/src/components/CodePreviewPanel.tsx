import { filePathFromFileUri, relativePathFromFileUri, workspaceFileUri } from '@codepapr/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { useAgentStore } from '../store/agentStore';
import { MonacoDiffEditor } from './MonacoDiffEditor';
import { MonacoTextEditor } from './MonacoTextEditor';
import type { PreviewTabView } from './usePreviewTab';
import './monacoPreviewActions';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  type MonacoEditorNavigationLocation,
  type MonacoExternalMarker,
  type MonacoLspHoverResult,
} from '@codepapr/editor';
import { languageFromPath, lspLanguageFromPath } from '../utils/editorLanguage';
import { IS_LITE } from '../buildFlavor';
import { getTranslation, type Lang } from '../utils/i18n';
import {
  describeLspSupport,
  isLikelyMissingLspServer,
  type LspSupportDescriptor,
} from '../utils/lspSupport';
import {
  getCachedLanguageIntelligence,
  scheduleLanguageIntelligenceRefresh,
  subscribeLanguageIntelligence,
  type LspServerDetails,
} from '../utils/languageIntelligence';
import type { GitFileSelection } from '../utils/workspaceGitPanel';
import { isLspFamilyEnabled } from '../utils/lspFamilies';
import { isImagePath, useFilePreview } from './useFilePreview';
import { useGitPreview } from './useGitPreview';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';
import { createPreviewFileCache } from './previewFileCache';

interface LspRequestEnvelope<T> {
  message: {
    result?: T;
  };
}

interface LspPosition {
  line?: number;
  character?: number;
}

interface LspRange {
  start?: LspPosition;
  end?: LspPosition;
}

type ManagedLspPhase = 'idle' | 'checking' | 'downloading' | 'extracting' | 'ready' | 'failed';

interface ManagedLspStatusEventPayload {
  workspacePath: string;
  languageId: string;
  phase: string;
  toolLabel: string;
  detail: string;
  cachePath?: string | null;
}

interface ManagedLspActivityState {
  phase: ManagedLspPhase;
  toolLabel: string;
  detail: string;
  cachePath: string;
}

interface LspMarkupContent {
  kind?: string;
  value?: string;
}

interface LspMarkedString {
  language?: string;
  value?: string;
}

interface LspHover {
  contents?: string | LspMarkupContent | LspMarkedString | Array<string | LspMarkupContent | LspMarkedString>;
  range?: LspRange;
}

interface LspLocationLike {
  uri?: string;
  range?: LspRange;
  targetUri?: string;
  targetRange?: LspRange;
  targetSelectionRange?: LspRange;
}

interface LspStatusState {
  status: 'idle' | 'starting' | 'ready' | 'unavailable';
  diagnostics: number;
  message: string;
  detail: string;
  installHint: LspSupportDescriptor | null;
}

interface CodePreviewPanelProps {
  workspacePath: string;
  tabView?: PreviewTabView;
  selectedPath: string | null;
  selectedGitFile: GitFileSelection | null;
  selectedLocation?: PreviewLocation | null;
  onNavigateToLocation?: (location: PreviewLocation) => void;
  lang?: Lang;
  prewarmPaths?: readonly string[];
}

const NO_PREWARM_PATHS: readonly string[] = [];
const PREVIEW_PREWARM_LIMIT = 12;
const PREVIEW_PREWARM_START_DELAY_MS = 80;
const PREVIEW_PREWARM_GAP_MS = 24;
const SELECTED_FILE_LSP_WARMUP_DELAY_MS = 120;

function formatCodeCheckProblemMessage(lang: Lang, count: number): string {
  if (lang === 'en') {
    return `Code checks found ${count} ${count === 1 ? 'issue' : 'issues'}.`;
  }
  if (lang === 'zh-TW') {
    return `代碼檢測發現 ${count} 個問題。`;
  }
  return `代码检测发现 ${count} 个问题。`;
}

function createIdleLspStatus(): LspStatusState {
  return {
    status: 'idle',
    diagnostics: 0,
    message: '',
    detail: '',
    installHint: null,
  };
}

function createIdleManagedLspActivity(): ManagedLspActivityState {
  return {
    phase: 'idle',
    toolLabel: '',
    detail: '',
    cachePath: '',
  };
}

function normalizeManagedLspPhase(phase: string | null | undefined): ManagedLspPhase {
  switch (phase) {
    case 'checking':
    case 'downloading':
    case 'extracting':
    case 'ready':
    case 'failed':
      return phase;
    default:
      return 'idle';
  }
}

function formatTemplate(template: string, replacements: Record<string, string>): string {
  return Object.entries(replacements).reduce(
    (current, [key, value]) => current.replaceAll(`{${key}}`, value),
    template
  );
}

function toLspPosition(lineNumber: number, column: number): Required<LspPosition> {
  return {
    line: Math.max(Math.floor(lineNumber) - 1, 0),
    character: Math.max(Math.floor(column) - 1, 0),
  };
}

function toPreviewRange(range: LspRange | undefined): MonacoLspHoverResult['range'] | undefined {
  if (!range?.start) {
    return undefined;
  }

  const startLineNumber = Math.max((range.start.line ?? 0) + 1, 1);
  const startColumn = Math.max((range.start.character ?? 0) + 1, 1);
  const endLineNumber = Math.max((range.end?.line ?? range.start.line ?? 0) + 1, startLineNumber);
  const endColumn = Math.max((range.end?.character ?? range.start.character ?? 0) + 1, startColumn);
  return {
    startLineNumber,
    startColumn,
    endLineNumber,
    endColumn,
  };
}

function toMarkdownSnippet(value: string | LspMarkupContent | LspMarkedString): string | null {
  if (typeof value === 'string') {
    return value;
  }

  if (
    typeof value?.value === 'string' &&
    'language' in value &&
    typeof value.language === 'string' &&
    value.language.trim()
  ) {
    return `\`\`\`${value.language}\n${value.value}\n\`\`\``;
  }

  if (typeof value?.value === 'string') {
    return value.value;
  }

  return null;
}

function normalizeLspHover(hover: LspHover | null | undefined): MonacoLspHoverResult | null {
  if (!hover) {
    return null;
  }

  const rawContents = Array.isArray(hover.contents)
    ? hover.contents
    : hover.contents
    ? [hover.contents]
    : [];
  const contents = rawContents
    .map((entry) => toMarkdownSnippet(entry))
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);

  if (contents.length === 0) {
    return null;
  }

  return {
    contents,
    range: toPreviewRange(hover.range),
  };
}

function normalizeDefinitionLocations(result: unknown): MonacoEditorNavigationLocation[] {
  const rawLocations = Array.isArray(result)
    ? result
    : result && typeof result === 'object'
    ? [result]
    : [];

  const seen = new Set<string>();
  const locations: MonacoEditorNavigationLocation[] = [];
  for (const rawLocation of rawLocations) {
    if (!rawLocation || typeof rawLocation !== 'object') continue;
    const location = rawLocation as LspLocationLike;
    const uri = typeof location.targetUri === 'string'
      ? location.targetUri
      : typeof location.uri === 'string'
      ? location.uri
      : null;
    const range = location.targetSelectionRange ?? location.targetRange ?? location.range;
    const previewRange = toPreviewRange(range);
    if (!uri || !previewRange) {
      continue;
    }

    const key = `${uri}:${previewRange.startLineNumber}:${previewRange.startColumn}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    locations.push({
      uri,
      lineNumber: previewRange.startLineNumber,
      column: previewRange.startColumn,
      endLineNumber: previewRange.endLineNumber,
      endColumn: previewRange.endColumn,
    });
  }

  return locations;
}

function buildManagedLspActivityMessage(
  activity: ManagedLspActivityState,
  labels: {
    checking: string;
    downloading: string;
    extracting: string;
    failed: string;
  }
): string {
  const replacements = { tool: activity.toolLabel || 'LSP' };
  switch (activity.phase) {
    case 'checking':
      return formatTemplate(labels.checking, replacements);
    case 'downloading':
      return formatTemplate(labels.downloading, replacements);
    case 'extracting':
      return formatTemplate(labels.extracting, replacements);
    case 'failed':
      return formatTemplate(labels.failed, replacements);
    default:
      return '';
  }
}

export function CodePreviewPanel({
  workspacePath,
  tabView,
  selectedPath,
  selectedGitFile,
  selectedLocation,
  onNavigateToLocation,
  lang,
  prewarmPaths = NO_PREWARM_PATHS,
}: CodePreviewPanelProps) {
  const settings = useAgentStore((state) => state.settings);
  const workspaceMutationVersion = useAgentStore((state) => state.workspaceMutationVersion) ?? 0;
  const activeGitSelection = selectedGitFile && selectedPath === selectedGitFile.path ? selectedGitFile : null;
  // A comparison can see a newer worktree than a previously opened source
  // file. Suspend prewarming and drop that source cache until comparison ends.
  const previewWorkspace = activeGitSelection ? '' : workspacePath;
  const previewFiles = useMemo(
    () => createPreviewFileCache(previewWorkspace, workspaceMutationVersion),
    [previewWorkspace, workspaceMutationVersion],
  );
  const activeLang: Lang = lang ?? settings.lang ?? 'zh-CN';
  const t = getTranslation(activeLang);
  const lspMissingServerSummaryText =
    t.lspMissingServerSummary ||
    (activeLang === 'en' ? 'Missing {language} LSP server' : '缺少 {language} LSP server');
  const lspMissingServerBannerText =
    t.lspMissingServerBanner ||
    (activeLang === 'en'
      ? 'No working LSP server was found for the current language.'
      : '当前语言缺少可用的 LSP server。');
  const lspRecommendedServersText =
    t.lspRecommendedServers || (activeLang === 'en' ? 'Recommended servers' : '推荐服务');
  const lspCandidateCommandsText =
    t.lspCandidateCommands || (activeLang === 'en' ? 'Candidate commands' : '候选命令');
  const lspInstallHintNpmText =
    t.lspInstallHintNpm ||
    (activeLang === 'en'
      ? 'This server is usually provided by repo dependencies. Run npm install first, or make sure the command is available on PATH.'
      : '通常由仓库依赖提供；请先执行 npm install，或确保这些命令已在 PATH 中。');
  const lspInstallHintSystemText =
    t.lspInstallHintSystem ||
    (activeLang === 'en'
      ? 'Install the server on this machine and make sure it is available on PATH.'
      : '请先在本机安装并加入 PATH。');
  const lspInstallHintManagedText =
    t.lspInstallHintManaged ||
    (activeLang === 'en'
      ? 'CodePapr will try to download and cache this language tool automatically. If that fails, check network access, disk permissions, or your local PATH.'
      : 'CodePapr 会优先托管下载并缓存该语言工具；如果失败，再检查网络、磁盘权限或本地 PATH。');
  const lspErrorDetailsText =
    t.lspErrorDetails || (activeLang === 'en' ? 'Error details' : '错误详情');
  const lspManagedCheckingText =
    t.lspManagedChecking ||
    (activeLang === 'en' ? 'Preparing managed LSP: {tool}' : '正在准备托管 LSP: {tool}');
  const lspManagedDownloadingText =
    t.lspManagedDownloading ||
    (activeLang === 'en' ? 'Downloading managed LSP: {tool}' : '正在下载托管 LSP: {tool}');
  const lspManagedExtractingText =
    t.lspManagedExtracting ||
    (activeLang === 'en' ? 'Extracting managed LSP: {tool}' : '正在解压托管 LSP: {tool}');
  const lspManagedInstallFailedText =
    t.lspManagedInstallFailed ||
    (activeLang === 'en' ? 'Managed LSP install failed: {tool}' : '托管 LSP 安装失败: {tool}');
  const lspManagedFallbackActiveText =
    t.lspManagedFallbackActive ||
    (activeLang === 'en' ? 'Currently using the built-in symbol fallback.' : '当前已回退到内建符号能力。');
  const lspManagedCachePathText =
    t.lspManagedCachePath || (activeLang === 'en' ? 'Cache path' : '缓存目录');
  const [lspStatus, setLspStatus] = useState<LspStatusState>(createIdleLspStatus());
  const [managedLspActivity, setManagedLspActivity] = useState<ManagedLspActivityState>(
    createIdleManagedLspActivity()
  );
  const [lspMarkers, setLspMarkers] = useState<MonacoExternalMarker[]>([]);
  const [lspServerDetails, setLspServerDetails] = useState<LspServerDetails | null>(null);
  const [showLspProblems, setShowLspProblems] = useState(false);
  const [mdPreviewMode, setMdPreviewMode] = useState(false);

  const isMarkdownPath = (selectedPath ?? '').toLowerCase().endsWith('.md');

  const activeView = activeGitSelection ? 'diff' : 'code';
  const gitDiffView = useGitPreview(workspacePath, activeGitSelection, workspaceMutationVersion, t);
  const target = selectedLocation?.path === selectedPath ? selectedLocation : undefined;
  const {
    previewContent, previewTruncated, previewError, isReadingFile, hasPreviewContent,
    imagePreviewUrl, failImage, firstLine, missingTarget, retryPreview,
  } = useFilePreview(workspacePath, activeGitSelection ? null : selectedPath, previewFiles, target);
  const lineNumberOffset = (firstLine ?? 1) - 1;
  const reveal = missingTarget ? undefined : target;
  const diffStats = gitDiffView.stats;
  const lspLanguageId = useMemo(() => {
    if (IS_LITE || !selectedPath || activeGitSelection || previewError || isReadingFile || previewTruncated) return null;
    const language = lspLanguageFromPath(selectedPath);
    return isLspFamilyEnabled(settings.lspDisabledFamilies, language) ? language : null;
  }, [activeGitSelection, isReadingFile, previewError, previewTruncated, selectedPath, settings.lspDisabledFamilies]);
  const lspFileUri = useMemo(
    () => (workspacePath && selectedPath ? workspaceFileUri(workspacePath, selectedPath) : null),
    [selectedPath, workspacePath]
  );
  const normalizedPrewarmPaths = useMemo(() => {
    const seen = new Set<string>();
    const nextPaths: string[] = [];

    for (const candidate of prewarmPaths) {
      const relativePath = candidate.trim();
      if (!relativePath || relativePath === selectedPath || isImagePath(relativePath) || seen.has(relativePath)) {
        continue;
      }
      seen.add(relativePath);
      nextPaths.push(relativePath);
      if (nextPaths.length >= PREVIEW_PREWARM_LIMIT) {
        break;
      }
    }

    return nextPaths;
  }, [prewarmPaths, selectedPath]);
  const managedLspActivityMessage = useMemo(
    () =>
      buildManagedLspActivityMessage(managedLspActivity, {
        checking: lspManagedCheckingText,
        downloading: lspManagedDownloadingText,
        extracting: lspManagedExtractingText,
        failed: lspManagedInstallFailedText,
      }),
    [
      lspManagedCheckingText,
      lspManagedDownloadingText,
      lspManagedExtractingText,
      lspManagedInstallFailedText,
      managedLspActivity,
    ]
  );
  const codeCheckProblemMessage = useMemo(
    () => formatCodeCheckProblemMessage(activeLang, lspStatus.diagnostics),
    [activeLang, lspStatus.diagnostics]
  );
  const lspMarkersBySeverity = useMemo(() => {
    const groups = { error: [] as MonacoExternalMarker[], warning: [] as MonacoExternalMarker[], info: [] as MonacoExternalMarker[], hint: [] as MonacoExternalMarker[] };
    for (const marker of lspMarkers) {
      groups[marker.severity].push(marker);
    }
    for (const group of Object.values(groups)) {
      group.sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
    }
    return groups;
  }, [lspMarkers]);
  useEffect(() => {
    setShowLspProblems(false);
    setMdPreviewMode(false);
  }, [selectedPath, workspacePath, target]);

  useEffect(() => {
    setManagedLspActivity(createIdleManagedLspActivity());
    if (!workspacePath || !lspLanguageId) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void listen<ManagedLspStatusEventPayload>('codepapr://lsp-managed-status', (event) => {
      if (disposed) {
        return;
      }

      const payload = event.payload;
      if (payload.workspacePath !== workspacePath || payload.languageId !== lspLanguageId) {
        return;
      }

      setManagedLspActivity({
        phase: normalizeManagedLspPhase(payload.phase),
        toolLabel: payload.toolLabel ?? '',
        detail: payload.detail ?? '',
        cachePath: payload.cachePath ?? '',
      });
    })
      .then((cleanup) => {
        if (disposed) {
          cleanup();
          return;
        }
        unlisten = cleanup;
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [lspLanguageId, workspacePath]);

  const handleNavigateToPreviewLocation = useCallback(
    (location: PreviewLocation) => {
      onNavigateToLocation?.(location);
    },
    [onNavigateToLocation]
  );

  const handleOpenEditorLocation = useCallback(
    (location: MonacoEditorNavigationLocation) => {
      handleNavigateToPreviewLocation({
        path: (workspacePath
          ? relativePathFromFileUri(workspacePath, location.uri)
          : null) ?? filePathFromFileUri(location.uri) ?? location.uri,
        line: location.lineNumber,
        column: location.column,
      });
    },
    [handleNavigateToPreviewLocation, workspacePath]
  );

  const provideLspHover = useCallback(
    async ({ lineNumber, column }: { lineNumber: number; column: number }) => {
      if (IS_LITE || !workspacePath || !selectedPath || !lspLanguageId || !lspFileUri || lspStatus.status !== 'ready') {
        return null;
      }

      try {
        const response = await invoke<LspRequestEnvelope<LspHover | null>>('lsp_request', {
          workspacePath,
          languageId: lspLanguageId,
          method: 'textDocument/hover',
          params: {
            textDocument: { uri: lspFileUri },
            position: toLspPosition(lineNumber, column),
          },
        });
        return normalizeLspHover(response.message.result);
      } catch {
        return null;
      }
    },
    [lspFileUri, lspLanguageId, lspStatus.status, selectedPath, workspacePath]
  );

  const provideLspDefinition = useCallback(
    async ({ lineNumber, column }: { lineNumber: number; column: number }) => {
      if (IS_LITE || !workspacePath || !selectedPath || !lspLanguageId || !lspFileUri || lspStatus.status !== 'ready') {
        return [];
      }

      try {
        const response = await invoke<LspRequestEnvelope<unknown>>('lsp_request', {
          workspacePath,
          languageId: lspLanguageId,
          method: 'textDocument/definition',
          params: {
            textDocument: { uri: lspFileUri },
            position: toLspPosition(lineNumber, column),
          },
        });
        return normalizeDefinitionLocations(response.message.result);
      } catch {
        return [];
      }
    },
    [lspFileUri, lspLanguageId, lspStatus.status, selectedPath, workspacePath]
  );

  useEffect(() => {
    if (!previewWorkspace || normalizedPrewarmPaths.length === 0) {
      return;
    }

    let cancelled = false;
    let startTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      void (async () => {
        for (const relativePath of normalizedPrewarmPaths) {
          if (cancelled) {
            return;
          }

          await previewFiles.read(relativePath, true).catch(() => undefined);

          if (cancelled) {
            return;
          }

          await new Promise<void>((resolve) => {
            const gapTimer = setTimeout(resolve, PREVIEW_PREWARM_GAP_MS);
            if (cancelled) {
              clearTimeout(gapTimer);
              resolve();
            }
          });
        }
      })();
    }, PREVIEW_PREWARM_START_DELAY_MS);

    return () => {
      cancelled = true;
      if (startTimer) {
        clearTimeout(startTimer);
        startTimer = null;
      }
    };
  }, [normalizedPrewarmPaths, previewFiles, previewWorkspace]);

  useEffect(() => {
    if (IS_LITE || !workspacePath || !selectedPath || !lspLanguageId) return;
    scheduleLanguageIntelligenceRefresh({
      invoke,
      workspacePath,
      paths: [selectedPath],
      delayMs: SELECTED_FILE_LSP_WARMUP_DELAY_MS,
      maxFiles: 1,
      disabledFamilies: settings.lspDisabledFamilies,
    });
  }, [lspLanguageId, selectedPath, settings.lspDisabledFamilies, workspacePath, workspaceMutationVersion]);

  useEffect(() => {
    if (IS_LITE) return;
    const applyCachedLanguageIntelligence = () => {
      if (!workspacePath || !selectedPath || !lspLanguageId) {
        setLspStatus(createIdleLspStatus());
        setManagedLspActivity(createIdleManagedLspActivity());
        setLspMarkers([]);
        setLspServerDetails(null);
        return;
      }

      const snapshot = getCachedLanguageIntelligence(workspacePath, selectedPath);
      if (!snapshot || snapshot.status === 'analyzing') {
        setLspStatus(createIdleLspStatus());
        setManagedLspActivity(createIdleManagedLspActivity());
        setLspMarkers([]);
        setLspServerDetails(null);
        return;
      }

      if (snapshot.status === 'ready') {
        const server = snapshot.server;
        setLspServerDetails(server);
        setManagedLspActivity((current) => {
          if (server?.toolOrigin === 'managed') {
            return {
              phase: 'ready',
              toolLabel: server.toolLabel ?? current.toolLabel,
              detail: '',
              cachePath: server.managedCachePath ?? current.cachePath,
            };
          }

          return current.phase === 'failed' ? current : createIdleManagedLspActivity();
        });
        setLspStatus({
          status: 'ready',
          diagnostics: snapshot.diagnostics,
          message: t.lspConnected,
          detail: '',
          installHint: null,
        });
        setLspMarkers(snapshot.markers);
        return;
      }

      const detail = snapshot.detail;
      const installHint =
        isLikelyMissingLspServer(detail) && lspLanguageId ? describeLspSupport(lspLanguageId) : null;
      setLspServerDetails(null);
      setLspStatus({
        status: 'unavailable',
        diagnostics: 0,
        message: installHint
          ? lspMissingServerSummaryText.replace('{language}', installHint.languageLabel)
          : detail,
        detail,
        installHint,
      });
      setLspMarkers([]);
    };

    applyCachedLanguageIntelligence();
    return subscribeLanguageIntelligence((snapshot) => {
      if (snapshot.workspacePath === workspacePath && snapshot.relativePath === selectedPath) {
        applyCachedLanguageIntelligence();
      }
    });
  }, [lspLanguageId, selectedPath, t.lspConnected, lspMissingServerSummaryText, workspacePath, workspaceMutationVersion]);

  if (!selectedPath) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-dim">
        {t.selectFileToPreview}
      </div>
    );
  }

  const retry = (
    <button type="button" disabled={isReadingFile} onClick={retryPreview} className="ml-2 underline disabled:opacity-50">
      {t.onboardingRetry}
    </button>
  );
  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden bg-base">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-3">
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {isReadingFile && <div role="status" className="text-xs text-fg-muted">{t.readingFile}</div>}
          {activeView === 'code' && previewError && (
            <div role="alert" className="overflow-auto break-words rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
              {t.previewUnavailable}: {previewError}{retry}
            </div>
          )}
          {activeView === 'code' && !previewError && (previewTruncated || missingTarget) && (
            <div role="status" className="rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-xs leading-relaxed text-warn">
              {missingTarget && target
                ? formatTemplate(t.previewTargetMissing, { line: String(target.line), column: String(target.column) })
                : firstLine ? formatTemplate(t.previewLineWindow, { line: String(firstLine) }) : t.previewTruncated}
              {missingTarget && retry}
            </div>
          )}
          {lspLanguageId &&
            ['checking', 'downloading', 'extracting'].includes(managedLspActivity.phase) && (
              <div className="rounded-xl border border-info-bg bg-info-bg px-3 py-2 text-xs leading-relaxed text-info">
                <div className="font-semibold text-info">{managedLspActivityMessage}</div>
                {managedLspActivity.cachePath && (
                  <div className="mt-1 font-mono text-[11px] text-info">
                    {lspManagedCachePathText}: {managedLspActivity.cachePath}
                  </div>
                )}
              </div>
            )}
          {lspLanguageId &&
            managedLspActivity.phase === 'failed' && (
              <div className="rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-xs leading-relaxed text-warn">
                <div className="font-semibold text-warn">{managedLspActivityMessage}</div>
                {managedLspActivity.detail && (
                  <div className="mt-1 font-mono text-[11px] text-fg-soft">
                    {lspErrorDetailsText}: {managedLspActivity.detail}
                  </div>
                )}
                {managedLspActivity.cachePath && (
                  <div className="mt-1 font-mono text-[11px] text-fg-soft">
                    {lspManagedCachePathText}: {managedLspActivity.cachePath}
                  </div>
                )}
                {lspStatus.status === 'ready' && lspServerDetails?.toolOrigin === 'builtin' && (
                  <div className="mt-1 text-fg-soft">{lspManagedFallbackActiveText}</div>
                )}
              </div>
            )}
          {lspLanguageId &&
            lspStatus.status === 'unavailable' &&
            lspStatus.installHint && (
              <div className="rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-xs leading-relaxed text-warn">
                <div className="font-semibold text-warn">
                  {lspMissingServerSummaryText.replace('{language}', lspStatus.installHint.languageLabel)}
                </div>
                <div className="mt-1">{lspMissingServerBannerText}</div>
                <div className="mt-1">
                  {lspStatus.installHint.installMode === 'npm'
                    ? lspInstallHintNpmText
                    : lspStatus.installHint.installMode === 'managed'
                    ? lspInstallHintManagedText
                    : lspInstallHintSystemText}
                </div>
                <div className="mt-1">
                  {lspRecommendedServersText}: {lspStatus.installHint.recommendedServers.join(' / ')}
                </div>
                <div className="mt-1 font-mono text-[11px] text-fg-soft">
                  {lspCandidateCommandsText}: {lspStatus.installHint.candidateCommands.join(', ')}
                </div>
                {lspStatus.detail && (
                  <div className="mt-2 font-mono text-[11px] text-fg-soft">
                    {lspErrorDetailsText}: {lspStatus.detail}
                  </div>
                )}
              </div>
            )}
          {lspLanguageId &&
            lspStatus.status === 'unavailable' &&
            !lspStatus.installHint &&
            lspStatus.detail && (
              <div className="rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-xs leading-relaxed text-warn">
                {t.lspUnavailable}: {lspStatus.detail}
              </div>
            )}
          {lspLanguageId &&
            lspStatus.status === 'ready' &&
            lspStatus.diagnostics > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowLspProblems((v) => !v)}
                  className="flex w-full items-center justify-between rounded-xl border border-warn-bg bg-warn-bg px-3 py-2 text-xs leading-relaxed text-warn transition-colors hover:border-warn-bg hover:bg-warn-bg"
                >
                  <span>{codeCheckProblemMessage}</span>
                  <svg
                    viewBox="0 0 16 16"
                    aria-hidden="true"
                    className={`ml-2 h-3.5 w-3.5 flex-shrink-0 text-warn transition-transform ${showLspProblems ? 'rotate-180' : ''}`}
                  >
                    <path d="M4 6 8 10 12 6" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" />
                  </svg>
                </button>
                {showLspProblems && (
                  <div className="mt-2 rounded-xl border border-line bg-base p-3">
                    <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-fg-muted">
                      {t.lspDiagnosticDetails}
                    </div>
                    <div className="max-h-[320px] space-y-3 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable">
                      {(['error', 'warning', 'info', 'hint'] as const).map((severity) =>
                        lspMarkersBySeverity[severity].length > 0 ? (
                          <div key={severity}>
                            <div className={`mb-1.5 flex items-center gap-1.5 text-[10px] font-medium ${
                              severity === 'error' ? 'text-danger' :
                              severity === 'warning' ? 'text-warn' :
                              severity === 'info' ? 'text-info' :
                              'text-fg-muted'
                            }`}>
                              <span className={`inline-block h-1.5 w-1.5 rounded-full ${
                                severity === 'error' ? 'bg-danger' :
                                severity === 'warning' ? 'bg-warn' :
                                severity === 'info' ? 'bg-info' :
                                'bg-slate-500'
                              }`} />
                              {severity === 'error' ? t.editorErrors :
                               severity === 'warning' ? t.editorWarnings :
                               severity === 'info' ? t.lspDiagnosticDetails :
                               'Hints'}
                              <span className="tabular-nums text-fg-dim">
                                {lspMarkersBySeverity[severity].length}
                              </span>
                            </div>
                            <div className="space-y-1">
                              {lspMarkersBySeverity[severity].map((marker, index) => (
                                <div
                                  key={`${marker.startLineNumber}:${marker.startColumn}-${marker.endLineNumber}:${marker.endColumn}-${index}`}
                                  className="flex items-start gap-2 rounded-md border border-line/50 px-2 py-1.5 text-[11px] leading-snug text-fg-soft hover:border-line-strong hover:bg-base transition-colors cursor-default"
                                >
                                  <span className="mt-px flex-shrink-0 rounded-full border border-slate-600 px-1.5 py-0 text-[10px] tabular-nums text-fg-muted">
                                    {marker.startLineNumber}
                                  </span>
                                  <span className="min-w-0 break-words">{marker.message}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : null
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          {activeView === 'code' && !previewError && isMarkdownPath && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setMdPreviewMode(false)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  !mdPreviewMode
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
                }`}
              >
                {t.markdownSource}
              </button>
              <button
                type="button"
                onClick={() => setMdPreviewMode(true)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  mdPreviewMode
                    ? 'border-accent-soft bg-accent-soft text-accent-text'
                    : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
                }`}
              >
                {t.markdownPreviewLabel}
              </button>
            </div>
          )}
          {activeView === 'code' && hasPreviewContent && mdPreviewMode && isMarkdownPath && (
            <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin scrollbar-stable rounded-xl border border-line bg-base px-5 py-4">
              <MarkdownRenderer content={previewContent} lang={activeLang} className="text-fg" />
            </div>
          )}
          {activeView === 'code' && !previewError && isImagePath(selectedPath) && imagePreviewUrl && (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-xl border border-line bg-base/70">
              <img
                key={imagePreviewUrl}
                src={imagePreviewUrl}
                alt={selectedPath}
                className="max-h-full max-w-full object-contain"
                style={{ imageRendering: 'auto' }}
                // #8：损坏/不支持的图片此前只显示空白区域、无任何提示。
                onError={() => failImage(t.imagePreviewLoadFailed)}
              />
            </div>
          )}
          {activeView === 'code' && hasPreviewContent && !mdPreviewMode && !isImagePath(selectedPath) && (
            <div className="min-h-0 flex-1" aria-busy={isReadingFile}>
              <MonacoTextEditor
                tabView={tabView}
                value={previewContent}
                language={languageFromPath(selectedPath)}
                minHeight={0}
                readOnly
                ariaLabel={t.codePreview}
                modelPath={selectedPath}
                revealLocation={reveal}
                lineNumberOffset={lineNumberOffset}
                externalMarkers={lspMarkers}
                externalMarkerOwner="codepapr-lsp"
                excludedDiagnosticMarkerOwners={["codepapr-lsp"]}
                lspHoverProvider={IS_LITE ? undefined : provideLspHover}
                lspDefinitionProvider={IS_LITE ? undefined : provideLspDefinition}
                onOpenLocation={handleOpenEditorLocation}
              />
            </div>
          )}
          {activeGitSelection && (gitDiffView.isLoading || gitDiffView.refreshing) && (
            <div role="status" className="text-xs text-fg-muted">{t.workspaceGitFileDiffLoading}</div>
          )}
          {activeGitSelection && gitDiffView.error && (
            <div role="alert" className="overflow-auto break-words rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
              {t.workspaceGitFileDiffUnavailable}: {gitDiffView.error}
              <button type="button" onClick={gitDiffView.retry} className="ml-2 underline">{t.onboardingRetry}</button>
            </div>
          )}
          {activeGitSelection && !gitDiffView.isLoading && !gitDiffView.error && (
            <>
              {diffStats !== null && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-fg-muted">
                  <span className="rounded-md border border-line px-2 py-1">
                    {t.workspaceGitDiffStat}: +{diffStats.added}/-{diffStats.deleted}
                  </span>
                </div>
              )}
              <div className="min-h-0 flex-1" aria-busy={gitDiffView.refreshing}>
                <MonacoDiffEditor
                  tabView={tabView}
                  originalValue={gitDiffView.originalContent}
                  modifiedValue={gitDiffView.modifiedContent}
                  language={languageFromPath(selectedPath)}
                  minHeight={0}
                  ariaLabel={t.codeDiffTab}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
