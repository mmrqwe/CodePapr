import { useEffect, useState, useCallback, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAgentStore, isApiConfigured } from './store/agentStore';
import { usePreviewStore } from './store/previewStore';
import { useBrowserViewStore } from './store/browserViewStore';
import { useAppRuntimeStore } from './store/appRuntimeStore';
import { usePermissionStore as usePaprPermissionStore } from './papr/permissionStore';
import { selectDockedPluginId } from './papr/pluginSurface';
import { useCharactersStore } from './store/charactersStore';
import { startCharacterActivityScheduler, useCharacterActivityStore } from './store/characterActivityStore';
import { pushDebugLog } from './store/debugLogStore';
import { registerSettingsFlushListener } from './utils/settingsFlush';
import {
  disposeMcpConfirmListener,
  initMcpConfirmListener,
  setMcpConfirmHandler,
  startMcpHealthCheck,
  stopMcpHealthCheck,
} from './tools/mcpTools';
import { useMcpConfirmStore } from './store/mcpConfirmStore';
import type { ReviewScope } from './utils/codeReview';
import { getTranslation, normalizeLang } from './utils/i18n';
import { usePermissionStore } from './store/permissionStore';
import type { PreviewLocation } from './utils/projectDiagnosticLocations';
import type { GitFileSelection } from './utils/workspaceGitPanel';
import { useAppThemeBoot } from './useAppThemeBoot';
import { switchWorkspaceApps } from './restoreWorkspaceApps';
import { AppMainView } from './AppMainView';

function normalizeSelectedPath(path: string | null, workspacePath: string): string | null {
  if (!path) {
    return null;
  }

  if (!path.trim()) {
    return null;
  }

  const normalizedWorkspacePath = workspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedPath = path.replace(/\\/g, '/');

  if (normalizedWorkspacePath && normalizedPath.startsWith(`${normalizedWorkspacePath}/`)) {
    return normalizedPath.slice(normalizedWorkspacePath.length + 1);
  }

  return normalizedPath.replace(/^\.\//, '');
}

function basename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

type MainTab = 'chat' | 'code';

// A held Web Lock keeps Chromium from suspending a hidden document with work
// scheduled. The SQLite claim still owns dispatch across windows and processes.
function keepCharacterActivityClock(): (() => void) | undefined {
  if (!navigator.locks) return;
  const controller = new AbortController();
  const release = new Promise<void>((resolve) => {
    controller.signal.addEventListener('abort', () => resolve(), { once: true });
  });
  void navigator.locks.request(
    'codepapr-character-activity',
    { mode: 'shared', signal: controller.signal },
    () => release,
  ).catch(() => undefined);
  return () => controller.abort();
}

export default function App() {
  const {
    loadSettings,
    showSettings,
    settings,
    setShowSettings,
    workspacePath,
    settingsLoaded,
    restoringProject,
    settingsPersistable,
  } = useAgentStore(
    useShallow((state) => ({
      loadSettings: state.loadSettings,
      showSettings: state.showSettings,
      settings: state.settings,
      setShowSettings: state.setShowSettings,
      workspacePath: state.workspacePath,
      settingsLoaded: state.settingsLoaded,
      restoringProject: state._restoringInitialProject,
      settingsPersistable: state._settingsPersistable,
    }))
  );
  const activePreviewSession = usePreviewStore((state) => state.activePreviewSession);
  const browserPanelOpen = useBrowserViewStore((state) => state.panelOpen);
  const browserEngine = useBrowserViewStore((state) => state.engine);
  const openBrowserPanel = useBrowserViewStore((state) => state.openPanel);
  const openedAppId = useAppRuntimeStore((state) => state.openedAppId);
  const pendingPermission = usePermissionStore((state) => state.pendingRequest);
  const hasEnabledCharacterActivity = useCharacterActivityStore((state) =>
    Object.values(state.activities).some((activity) => activity.enabled),
  );
  const pendingMcpConfirm = useMcpConfirmStore((state) => state.pendingConfirm);
  const dockedPluginId = useAppRuntimeStore((state) =>
    selectDockedPluginId({
      apps: state.apps,
      pinnedPluginIds: state.pinnedPluginIds,
      pluginChrome: state.pluginChrome,
    }),
  );
  const t = getTranslation(settings.lang);
  const [showStats, setShowStats] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showProjectSwitcher, setShowProjectSwitcher] = useState(false);
  const [showSkillMarket, setShowSkillMarket] = useState(false);
  const [showCharacters, setShowCharacters] = useState(false);
  const [showProjectConfig, setShowProjectConfig] = useState(false);
  const [workbenchHidden, setWorkbenchHidden] = useState(false);
  const [showCodeReview, setShowCodeReview] = useState<ReviewScope | null>(null);
  const [activeMainTab, setActiveMainTab] = useState<MainTab>('chat');
  const pendingChatJump = useAgentStore((state) => state._pendingChatJump);
  useEffect(() => {
    if (pendingChatJump) setActiveMainTab('chat');
  }, [pendingChatJump]);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedGitFile, setSelectedGitFile] = useState<GitFileSelection | null>(null);
  const [isGitPanelExpanded, setIsGitPanelExpanded] = useState(false);
  const [selectedDiagnosticLocation, setSelectedDiagnosticLocation] = useState<PreviewLocation | null>(null);
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  // Incomplete custom routes belong in the profile editor. Quick setup
  // must never convert them into a different provider.
  const showOnboarding = settingsLoaded && !onboardingDismissed && !showSettings &&
    (!settingsPersistable || (settings.apiMode === 'deepseek' && !isApiConfigured(settings)));
  const selectedFileName = selectedPath ? basename(selectedPath) : null;
  const nativeLayerBlocked = Boolean(
    showSettings
      || (showCharacters && settings.experimentalCharacters)
      || showAbout
      || showProjectSwitcher
      || showStats
      || showProjectConfig
      || showSkillMarket
      || showCodeReview
      || openedAppId
      || activePreviewSession
      || pendingPermission
      || pendingMcpConfirm
      || showOnboarding,
  );

  useEffect(() => {
    document.documentElement.lang = normalizeLang(settings.lang);
  }, [settings.lang]);

  const started = useRef(false);
  useEffect(() => {
    // A second startup read can race the first workspace open and overwrite
    // edits. React Strict Mode replays subscriptions, not the initial restore.
    if (!started.current) {
      started.current = true;
      void loadSettings();
      void useCharactersStore.getState().loadCharacters();
    }
    registerSettingsFlushListener();
    void initMcpConfirmListener();
    setMcpConfirmHandler((request, signal) => useMcpConfirmStore.getState().requestConfirm(request, signal));
    startMcpHealthCheck(30_000, (serverIds) => {
      pushDebugLog('mcp', 'pruned dead MCP connections', { serverIds });
    });
    return () => {
      stopMcpHealthCheck();
      setMcpConfirmHandler(null);
      useMcpConfirmStore.getState().cancelPendingConfirms();
      void disposeMcpConfirmListener();
    };
  }, [loadSettings]);

  useEffect(() => {
    if (settingsLoaded && settings.experimentalCharacters) {
      return startCharacterActivityScheduler();
    }
  }, [settingsLoaded, settings.experimentalCharacters]);

  useEffect(() => {
    if (settings.experimentalCharacters && hasEnabledCharacterActivity) {
      return keepCharacterActivityClock();
    }
  }, [settings.experimentalCharacters, hasEnabledCharacterActivity]);

  useAppThemeBoot(settingsLoaded && settingsPersistable);

  useEffect(() => {
    setShowStats(false);
    setShowProjectConfig(false);
    setActiveMainTab('chat');
    setSelectedPath(null);
    setSelectedGitFile(null);
    setSelectedDiagnosticLocation(null);
    // 切换工作区后重新加载 Papr 权限设置。应用清单只由当前挂载的副本提供。
    usePaprPermissionStore.getState().clearAll();

    // 扫描 .CodePapr/apps/ 目录，恢复之前创建的应用。
    // 应用文件持久化在磁盘上，但注册信息（内存 map + store）在进程重启后丢失，
    // 因此需要在 workspace 打开时重新注册。
    // 无工作区时也要恢复 global 应用（空串 = scan 只扫 ~/.codepapr/apps）：
    // 否则市场装到全局的应用在冷启动无工作区时不可见、协议未注册。
    return switchWorkspaceApps(workspacePath);
  }, [workspacePath]);

  useEffect(() => {
    if (!settings.experimentalCharacters) {
      setShowCharacters(false);
    }
  }, [settings.experimentalCharacters]);

  const handleSelectPath = useCallback(
    (path: string | null) => {
      const normalizedPath = normalizeSelectedPath(path, workspacePath);
      setSelectedPath(normalizedPath);
      setSelectedDiagnosticLocation(null);
      // 同一路径也可能从 Git 对比切回工作区原文件。
      setSelectedGitFile(null);
      setActiveMainTab(normalizedPath ? 'code' : 'chat');
    },
    [workspacePath]
  );

  const handleNavigateToLocation = useCallback((location: PreviewLocation) => {
    const normalizedPath = normalizeSelectedPath(location.path, workspacePath);
    if (!normalizedPath) {
      return;
    }

    setSelectedPath(normalizedPath);
    setSelectedGitFile(null);
    setSelectedDiagnosticLocation({ ...location, path: normalizedPath });
    setActiveMainTab('code');
  }, [workspacePath]);

  const pendingSelection = useAgentStore((state) => state._pendingSelectLocation);
  useEffect(() => {
    // A graph link may be waiting for the user to finish a settings draft.
    // Revealing a location in Monaco also moves keyboard focus to the editor.
    if (showSettings) return;
    const current = useAgentStore.getState();
    if (!pendingSelection || current._pendingSelectLocation !== pendingSelection) return;
    useAgentStore.setState({ _pendingSelectLocation: null });
    if (pendingSelection.workspacePath !== workspacePath || workspacePath !== current.workspacePath) return;
    const { path, line } = pendingSelection;
    if (line && Number.isInteger(line) && line > 0) handleNavigateToLocation({ path, line, column: 1 });
    else handleSelectPath(path);
  }, [pendingSelection, workspacePath, showSettings, handleNavigateToLocation, handleSelectPath]);

  const handleCloseCodeTab = () => {
    setActiveMainTab('chat');
    setSelectedPath(null);
    setSelectedGitFile(null);
    setSelectedDiagnosticLocation(null);
  };

  return (
    <AppMainView
      loadingFirstProject={(!settingsLoaded || restoringProject) && !workspacePath}
      workspacePath={workspacePath}
      t={t}
      openedAppId={openedAppId}
      isGitPanelExpanded={isGitPanelExpanded}
      settings={settings}
      selectedPath={selectedPath}
      selectedGitFile={selectedGitFile}
      handleSelectPath={handleSelectPath}
      setSelectedPath={setSelectedPath}
      setSelectedDiagnosticLocation={setSelectedDiagnosticLocation}
      setSelectedGitFile={setSelectedGitFile}
      setActiveMainTab={setActiveMainTab}
      setShowCodeReview={setShowCodeReview}
      setIsGitPanelExpanded={setIsGitPanelExpanded}
      workbenchHidden={workbenchHidden}
      dockedPluginId={dockedPluginId}
      setShowSettings={setShowSettings}
      setShowCharacters={setShowCharacters}
      setShowStats={setShowStats}
      setShowAbout={setShowAbout}
      handleNavigateToLocation={handleNavigateToLocation}
      activeMainTab={activeMainTab}
      selectedFileName={selectedFileName}
      handleCloseCodeTab={handleCloseCodeTab}
      selectedDiagnosticLocation={selectedDiagnosticLocation}
      showSettings={showSettings}
      showCharacters={showCharacters}
      showAbout={showAbout}
      showProjectSwitcher={showProjectSwitcher}
      setShowProjectSwitcher={setShowProjectSwitcher}
      showStats={showStats}
      showProjectConfig={showProjectConfig}
      setShowProjectConfig={setShowProjectConfig}
      setShowSkillMarket={setShowSkillMarket}
      showSkillMarket={showSkillMarket}
      showCodeReview={showCodeReview}
      showOnboarding={showOnboarding}
      setOnboardingDismissed={setOnboardingDismissed}
      nativeLayerBlocked={nativeLayerBlocked}
      activePreviewSession={activePreviewSession}
      browserPanelOpen={browserPanelOpen}
      browserEngine={browserEngine}
      openBrowserPanel={openBrowserPanel}
      setWorkbenchHidden={setWorkbenchHidden}
    />
  );
}
