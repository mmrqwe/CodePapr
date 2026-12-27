import { createPortal } from 'react-dom';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { FileTreeViewport } from './fileTree/FileTreeViewport';
import { FileTreePages } from './fileTree/FileTreePages';
import { useFileTree } from './fileTree/useFileTree';
import { hasDeeperFiles, MAX_SCAN_DEPTH } from './insights/graphInputs';
import { ProjectSwitcherModal } from './ProjectSwitcherModal';
import { useAgentStore } from '../store/agentStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { SplitPane } from './SplitPane';
import { WorkspaceInsightPanel } from './WorkspaceInsightPanel';
import { AppDockPanel } from './AppDockPanel';
import { getTranslation } from '../utils/i18n';

// Code-split: only rendered when previewPlacement === 'split', and the code
// preview pulls in Monaco-flavored syntax highlighting and large helpers.
const CodePreviewPanel = lazy(() =>
  import('./CodePreviewPanel').then((m) => ({ default: m.CodePreviewPanel }))
);
import { type GitFileSelection } from '../utils/workspaceGitPanel';
import { clearLanguageIntelligenceWorkspace } from '../utils/languageIntelligence';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';
import { hasAnyProjectMapCandidate } from '../tools/workspaceToolUtils';

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

interface CodingWorkbenchProps {
  selectedPath: string | null;
  selectedGitFile: GitFileSelection | null;
  selectedLocation?: PreviewLocation | null;
  hideWorkspaceHeader?: boolean;
  hideProjectSummary?: boolean;
  previewPlacement?: 'split' | 'hidden';
  onSelectPath: (path: string | null) => void;
  onNavigateToLocation?: (location: PreviewLocation) => void;
}

type HiddenSidebarTab = 'tree' | 'projectgraph' | 'apps';

export function CodingWorkbench({
  selectedPath,
  selectedGitFile,
  selectedLocation,
  hideWorkspaceHeader = false,
  hideProjectSummary = false,
  previewPlacement = 'split',
  onSelectPath,
  onNavigateToLocation,
}: CodingWorkbenchProps) {
  const settings = useAgentStore((state) => state.settings);
  const workspacePath = useAgentStore((state) => state.workspacePath);
  const [browsing, setBrowsing] = useState(false);
  const t = getTranslation(settings.lang);
  const appCount = useAppRuntimeStore((state) => state.apps.length);
  const appMountSignal = useAppRuntimeStore((state) => state.mountSignal);
  const {
    entries, treeTruncated, isLoadingTree, folderError, retry,
    entryByPath, directoryCount, visibleRows, expanded, toggleDirectory, visiblePages, turnPage, pageJump,
  } = useFileTree(workspacePath, selectedPath, selectedLocation);
  const [hiddenSidebarTab, setHiddenSidebarTab] = useState<HiddenSidebarTab>('tree');
  const [projectGraphProgress, setProjectGraphProgress] = useState<{ phase: string; current: number; total: number } | null>(null);
  const [projectGraphLoading, setProjectGraphLoading] = useState(false);
  useEffect(() => {
    if (appMountSignal > 0) {
      setHiddenSidebarTab('apps');
    }
  }, [appMountSignal]);

  const handleProjectGraphProgress = useCallback((progress: { phase: string; current: number; total: number } | null, isLoading: boolean) => {
    setProjectGraphProgress(progress);
    setProjectGraphLoading(isLoading);
    useAgentStore.getState().setProjectGraphLoading(isLoading, progress ?? undefined);
  }, []);

  const projectName = workspacePath ? basename(workspacePath) : t.unselected;
  const fileCount = entries.length - directoryCount;
  const previewPrewarmPaths = useMemo(() => {
    const nextPaths: string[] = [];
    const seen = new Set<string>();

    if (selectedPath) {
      seen.add(selectedPath);
      nextPaths.push(selectedPath);
    }

    for (const row of visibleRows) {
      if (row.isDir || seen.has(row.path)) {
        continue;
      }

      const entry = entryByPath.get(row.path);
      if (!entry || entry.bytes > 300_000) {
        continue;
      }

      seen.add(row.path);
      nextPaths.push(row.path);
      if (nextPaths.length >= 12) {
        break;
      }
    }

    return nextPaths;
  }, [entryByPath, selectedPath, visibleRows]);
  const previousWorkspacePathRef = useRef<string | null>(null);
  const canStartProjectGraph = useMemo(() => !!workspacePath && !isLoadingTree &&
    (hasAnyProjectMapCandidate(entries, settings.projectGraphMaxFileBytes) ||
      hasDeeperFiles(entries, settings.projectGraphMaxDepth || MAX_SCAN_DEPTH)),
    [entries, workspacePath, isLoadingTree, settings.projectGraphMaxDepth, settings.projectGraphMaxFileBytes]);

  useEffect(() => {
    if (!canStartProjectGraph) return;
    useAgentStore.getState().setProjectGraphLoading(true);
    return () => useAgentStore.getState().setProjectGraphLoading(false);
  }, [canStartProjectGraph, workspacePath]);

  useEffect(() => {
    const previousWorkspacePath = previousWorkspacePathRef.current;
    if (previousWorkspacePath && previousWorkspacePath !== workspacePath) {
      clearLanguageIntelligenceWorkspace(previousWorkspacePath);
    }
    previousWorkspacePathRef.current = workspacePath || null;
  }, [workspacePath]);

  const chooseFolder = () => setBrowsing(true);

  const fileTreeContent = (
    <>
      <FileTreePages key={workspacePath + ':pages'} pages={visiblePages} turnPage={turnPage} rootName={projectName} t={t} />
      <FileTreeViewport key={workspacePath} rows={visibleRows} selectedPath={selectedPath} expanded={expanded}
        selection={selectedLocation} pageJump={pageJump}
        onSelectPath={onSelectPath} onToggleDirectory={toggleDirectory} label={t.fileTree}>
        {isLoadingTree && entries.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-fg-muted">
            <span>{t.loadingProject}</span>
            <span className="inline-flex h-1 w-16 overflow-hidden rounded-full bg-raised">
              <span className="status-indicator-bar h-full w-3 rounded-full bg-accent-soft" />
            </span>
          </div>
        )}
        {!isLoadingTree && entries.length === 0 && !folderError && (
          <div className="px-2 py-6 text-center text-xs text-fg-dim">{t.noFiles}</div>
        )}
        {!isLoadingTree && folderError && (
          <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
            <p className="text-xs leading-relaxed text-danger">
              {settings.lang === 'en'
                ? `Failed to load the file list: ${folderError}`
                : settings.lang === 'zh-TW'
                  ? `檔案列表載入失敗：${folderError}`
                  : `文件列表加载失败：${folderError}`}
            </p>
            <button
              type="button"
              onClick={retry}
              className="rounded-md border border-danger-bg px-2.5 py-1 text-[11px] text-danger transition-colors hover:bg-danger-bg"
            >
              {t.reloadProject}
            </button>
          </div>
        )}
        {!isLoadingTree && !folderError && treeTruncated && !visiblePages.length && (
          <div className="px-2 py-2 text-center text-xs leading-relaxed text-warn">
            {t.fileTreeTruncated}
          </div>
        )}
      </FileTreeViewport>
    </>
  );

  return (
    <div className="flex h-full flex-col select-none">
      {browsing && createPortal(<ProjectSwitcherModal browseOnOpen onClose={() => setBrowsing(false)} />, document.body)}
      {!hideWorkspaceHeader && (
        <div className="border-b border-line px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-fg-soft">{t.workbench}</h2>
              <p className="mt-0.5 truncate text-[11px] text-fg-dim">{workspacePath || t.projectEmptyDesc}</p>
            </div>
            <button
              type="button"
              onClick={chooseFolder}
              title={workspacePath ? t.changeFolderTip : t.selectFolderTip}
              className="h-8 flex-shrink-0 rounded-lg border border-accent-soft px-2.5 text-xs font-medium text-accent-text
                         transition-colors hover:border-accent hover:text-fg"
            >
              {workspacePath ? t.changeFolder : t.selectFolder}
            </button>
          </div>
        </div>
      )}

      {!workspacePath ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-fg-muted">
          <div className="text-sm font-semibold text-fg-soft">{t.projectEmptyTitle}</div>
            <p className="mt-2 max-w-[260px] text-xs leading-relaxed text-fg-dim">{t.projectEmptyDesc}</p>
          <button
            type="button"
            onClick={chooseFolder}
            className="mt-4 rounded-xl bg-accent px-4 py-2 text-xs font-semibold text-on-accent transition-shadow hover:shadow-md"
          >
            {t.selectFolder}
          </button>
          {folderError && <p className="mt-3 text-xs text-danger">{folderError}</p>}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {isLoadingTree && entries.length === 0 && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-base/80 backdrop-blur-sm">
              <div className="flex flex-col items-center gap-4 rounded-2xl border border-line bg-base px-10 py-8 shadow-2xl">
                <div className="text-sm font-semibold text-fg">{t.workspaceInitLoading}</div>
                <div className="flex flex-col items-center gap-2">
                   <span className="text-[11px] text-accent-text">
                     {isLoadingTree
                       ? t.loadingProject
                       : projectGraphProgress
                         ? projectGraphProgress.phase === 'reading-files'
                           ? t.workspaceProjectGraphProgressFiles
                           : projectGraphProgress.phase === 'resolving-symbols'
                             ? t.workspaceProjectGraphProgressSymbols
                             : projectGraphProgress.phase === 'building'
                               ? t.workspaceProjectGraphProgressBuilding
                               : projectGraphProgress.phase === 'enriching'
                                 ? t.workspaceProjectGraphProgressEnriching
                                 : t.workspaceGitInitProgress
                         : t.workspaceInsightsLoading}
                  </span>
                  <div className="h-1.5 w-48 overflow-hidden rounded-full bg-raised">
                    <div className="status-indicator-bar h-full w-10 rounded-full bg-accent-soft" />
                  </div>
                </div>
              </div>
            </div>
          )}
          {!hideProjectSummary && (
            <div className="border-b border-line px-4 py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate text-xs font-semibold text-fg">{projectName}</div>
                  <div className="mt-0.5 text-[10px] text-fg-dim">
                    {directoryCount} {t.directoriesLabel} · {fileCount} {t.filesLabel}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {isLoadingTree && (
                    <span className="text-[10px] text-fg-muted">{t.loadingProject}</span>
                  )}
                  {projectGraphLoading && !projectGraphProgress && (
                    <span className="flex items-center gap-1.5 text-[10px] text-accent">
                      <span>{t.workspaceInsightsLoading}</span>
                      <span className="inline-flex h-1 w-12 overflow-hidden rounded-full bg-raised">
                        <span className="status-indicator-bar h-full w-3 rounded-full bg-accent-soft" />
                      </span>
                    </span>
                  )}
                  {projectGraphLoading && projectGraphProgress && (
                    <span className="flex items-center gap-1.5 text-[10px] text-accent">
                      <span>
                        {projectGraphProgress.phase === 'reading-files'
                          ? t.workspaceProjectGraphProgressFiles
                          : projectGraphProgress.phase === 'resolving-symbols'
                            ? t.workspaceProjectGraphProgressSymbols
                            : projectGraphProgress.phase === 'building'
                              ? t.workspaceProjectGraphProgressBuilding
                              : projectGraphProgress.phase === 'enriching'
                                ? t.workspaceProjectGraphProgressEnriching
                                : t.workspaceGitInitProgress}
                      </span>
                      {projectGraphProgress.total > 0 && (
                        <span className="inline-flex h-1.5 w-16 overflow-hidden rounded-full bg-raised">
                          <span
                            className="h-full rounded-full bg-accent transition-all duration-300"
                            style={{ width: `${Math.round((projectGraphProgress.current / projectGraphProgress.total) * 100)}%` }}
                          />
                        </span>
                      )}
                    </span>
                  )}
                  <span className="flex-shrink-0 rounded-full border border-green-500/40 px-2 py-0.5 text-[10px] font-semibold text-green-300">
                    {t.projectLoaded}
                  </span>
                </div>
              </div>
              {folderError && <div className="mt-2 text-xs text-danger">{folderError}</div>}
              {treeTruncated && !visiblePages.length && <div className="mt-2 text-xs text-warn">{t.fileTreeTruncated}</div>}
            </div>
          )}

          {previewPlacement === 'hidden' ? (
            <section className="flex h-full min-h-0 flex-col overflow-hidden bg-base">
              <div className="workbench-tabs shrink-0 border-b border-line px-1.5 py-2">
                <div className="flex flex-wrap items-stretch gap-1">
                  <button
                    type="button"
                    onClick={() => setHiddenSidebarTab('tree')}
                    aria-pressed={hiddenSidebarTab === 'tree'}
                    className={`whitespace-nowrap rounded-md border px-1.5 py-1.5 text-xs font-medium transition-colors ${
                      hiddenSidebarTab === 'tree'
                        ? 'border-accent-soft bg-accent-soft text-accent-text'
                        : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
                    }`}
                  >
                    {t.fileTree}
                  </button>
                  <button
                    type="button"
                    onClick={() => setHiddenSidebarTab('projectgraph')}
                    aria-pressed={hiddenSidebarTab === 'projectgraph'}
                    aria-busy={projectGraphLoading}
                    title={projectGraphLoading ? t.workspaceInsightsLoading : t.workspaceProjectGraph}
                    aria-label={t.graphTab}
                    className={`whitespace-nowrap rounded-md border px-1.5 py-1.5 text-xs font-medium transition-colors ${
                      hiddenSidebarTab === 'projectgraph'
                        ? 'border-accent-soft bg-accent-soft text-accent-text'
                        : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
                    }`}
                  >
                    {projectGraphLoading && <span aria-hidden="true" className="mr-1 inline-block h-2 w-2 animate-pulse rounded-full bg-accent" />}
                    <span className="graph-full">{t.graphTab}</span>
                    <span className="graph-short">{t.graphTabShort}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setHiddenSidebarTab('apps')}
                    aria-pressed={hiddenSidebarTab === 'apps'}
                    title={t.appDockTabTip}
                    className={`flex shrink-0 items-center gap-1 rounded-md border px-1.5 py-1.5 text-xs font-medium transition-colors ${
                      hiddenSidebarTab === 'apps'
                        ? 'border-accent-soft bg-accent-soft text-accent-text'
                        : 'border-line text-fg-muted hover:border-accent-soft hover:text-fg'
                    }`}
                  >
                    {t.appDockTab}
                    {appCount > 0 && (
                      <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-accent-soft px-1 text-[10px] font-semibold text-fg">
                        {appCount}
                      </span>
                    )}
                  </button>
                </div>
              </div>
              {hiddenSidebarTab === 'tree' && isLoadingTree && entries.length > 0 && (
                <div className="flex items-center gap-2 border-b border-line px-4 py-2 text-[10px] text-fg-muted">
                  <span>{t.loadingProject}</span>
                  <span className="inline-flex h-1 w-10 overflow-hidden rounded-full bg-raised">
                    <span className="status-indicator-bar h-full w-3 rounded-full bg-accent-soft" />
                  </span>
                </div>
              )}
              <div className="min-h-0 flex-1 overflow-hidden relative">
                <div hidden={hiddenSidebarTab !== 'projectgraph'} className="h-full">
                  <WorkspaceInsightPanel
                    workspacePath={workspacePath}
                    entries={entries}
                    lang={settings.lang ?? 'zh-CN'}
                    selectedPath={selectedPath}
                    onSelectPath={onSelectPath}
                    truncated={treeTruncated}
                    onNavigateToLocation={onNavigateToLocation}
                    canStartLoading={canStartProjectGraph}
                    onProgressChange={handleProjectGraphProgress}
                  />
                </div>
                {hiddenSidebarTab === 'tree' && (
                  <div className="flex h-full flex-col">{fileTreeContent}</div>
                )}
                {hiddenSidebarTab === 'apps' && (
                  <div className="flex h-full flex-col">
                    <AppDockPanel lang={settings.lang} />
                  </div>
                )}
              </div>
            </section>
          ) : (
            <SplitPane
              direction="horizontal"
              separatorLabel={t.resizeFileTree}
              defaultRatio={0.34}
              minFirstSize={220}
              minSecondSize={320}
              className="min-h-0 flex-1"
              first={
                <section className="flex h-full min-h-0 flex-col overflow-hidden border-r border-line bg-base">
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{fileTreeContent}</div>
                </section>
              }
              second={
                <Suspense fallback={null}>
                  <CodePreviewPanel
                    workspacePath={workspacePath}
                    selectedPath={selectedPath}
                    selectedGitFile={selectedGitFile}
                    selectedLocation={selectedLocation}
                    onNavigateToLocation={onNavigateToLocation}
                    lang={settings.lang}
                    prewarmPaths={previewPrewarmPaths}
                  />
                </Suspense>
              }
            />
          )}
        </div>
      )}
    </div>
  );
}
