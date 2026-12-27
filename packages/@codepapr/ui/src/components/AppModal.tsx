import { useState, useCallback } from 'react';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { useAgentStore } from '../store/agentStore';
import { getTranslation, type Lang } from '../utils/i18n';
import { appMountKey, usePaprFrame, type AppLogEntry } from '../papr/usePaprFrame';
import { useAppBackendHealth } from '../papr/useAppBackendHealth';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { launchAppBackend } from '../tools/appBackendLaunch';
import { usePermissionStore as usePaprPermissionStore } from '../papr/permissionStore';
import { resolveEffectiveAccess } from '../papr/levelGrants';
import { normalizeWorkspaceId } from '../papr/projectRecordScope';

interface AppModalProps {
  lang?: Lang;
}

export function AppModal({ lang }: AppModalProps) {
  const openedApp = useAppRuntimeStore(state => state.apps.find(app => app.appId === state.openedAppId));
  if (!openedApp) return null;
  return <AppWindow key={appMountKey(openedApp)} openedApp={openedApp} lang={lang} />;
}

function AppWindow({ openedApp, lang }: AppModalProps & { openedApp: AppInstance }) {
  useAppBackendHealth(openedApp);
  const t = getTranslation(lang);
  const closeAppModal = useAppRuntimeStore(state => state.closeAppModal);
  const reloadApp = useAppRuntimeStore(state => state.reloadApp);
  const workspacePath = useAgentStore(state => state.workspacePath);
  const { titleId, dialogProps } = useSettingsDialog(closeAppModal);
  const [backendError, setError] = useState('');
  const [restartOwner, setRestartOwner] = useState<AppInstance | null>(null);
  const restarting = restartOwner === openedApp;
  const [showDetails, setShowDetails] = useState(false);
  const [showConsole, setShowConsole] = useState(false);
  const [consoleLogs, setConsoleLogs] = useState<AppLogEntry[]>([]);
  const { manifest, documentKey, frame, issue } = usePaprFrame(openedApp, entry => {
    setConsoleLogs(prev => [...prev.slice(-199), entry]);
  });
  const handleRestartBackend = useCallback(async () => {
    if (!openedApp?.command || !openedApp.port) return;
    setRestartOwner(openedApp);
    setError('');
    try {
      await launchAppBackend(
        {
          appId: openedApp.appId,
          command: openedApp.command,
          args: openedApp.args ?? [],
          port: openedApp.port,
          manifestJson: openedApp.manifestJson,
        },
        workspacePath,
      );
    } catch (e) {
      const current = useAppRuntimeStore.getState();
      if (current.openedAppId === openedApp.appId && current.apps.includes(openedApp)) {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setRestartOwner((owner) => owner === openedApp ? null : owner);
    }
  }, [openedApp, workspacePath]);

  const appSettings = usePaprPermissionStore(state => state.appSettings);
  const effectiveAccess = manifest && appSettings
    ? resolveEffectiveAccess(
        manifest,
        appSettings,
        openedApp.appId,
        normalizeWorkspaceId(workspacePath),
      )
    : null;
  const hasMeta = !!manifest;
  const hasBackend = !!(openedApp.command && openedApp.port);
  const backendStopped = hasBackend && !(openedApp.pid && openedApp.url);

  return (
    <div {...dialogProps} className="flex h-full w-full min-w-0 flex-col bg-base">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <button
          type="button"
          data-dialog-focus
          onClick={closeAppModal}
          title={t.appModalClose}
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:bg-base hover:text-fg"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">          <path d="M19 12H5M12 19l-7-7 7-7"/></svg>
          {t.appModalClose}
        </button>

        <div className="min-w-0 flex-1">
          <span id={titleId} className="block truncate text-xs font-semibold text-fg" title={openedApp.title}>{openedApp.title}</span>
        </div>

        {hasMeta && (
          <button
            type="button"
            onClick={() => setShowDetails(!showDetails)}
            title={t.appModalDetails}
            aria-expanded={showDetails}
            className={`shrink-0 rounded px-1.5 py-1 text-[10px] transition-colors ${
              showDetails
                ? 'bg-accent-soft text-accent-text'
                : 'text-fg-dim hover:text-fg-muted'
            }`}
          >
            {showDetails ? '▾' : '▸'} {t.appModalInfo}
          </button>
        )}

        <button
          type="button"
          onClick={() => setShowConsole((v) => !v)}
          title={t.appModalConsole}
          aria-expanded={showConsole}
          className={`shrink-0 rounded px-1.5 py-1 text-[10px] transition-colors ${
            showConsole
              ? 'bg-accent-soft text-accent-text'
              : 'text-fg-dim hover:text-fg-muted'
          }`}
        >
          {showConsole ? '▾' : '▸'} {t.appModalConsole}
          {consoleLogs.length > 0 ? ` (${consoleLogs.length})` : ''}
        </button>

        <button
          type="button"
          onClick={() => reloadApp(openedApp.appId)}
          className="shrink-0 rounded px-1.5 py-1 text-[10px] text-fg-muted transition-colors hover:text-fg-soft"
          title={t.appModalReload}
        >
          ⟳ {t.appModalReload}
        </button>
      </div>

      <div
        className="max-h-[45vh] shrink-0 overflow-y-auto [overflow-wrap:anywhere]"
        role={showDetails || showConsole ? 'region' : undefined}
        tabIndex={showDetails || showConsole ? 0 : undefined}
        aria-label={showDetails ? t.appModalDetails : showConsole ? t.appModalConsole : undefined}
      >
        {backendStopped && (
          <div className="mx-3 mt-2 flex shrink-0 items-center justify-between gap-2 rounded-lg border border-warn-bg bg-warn-bg px-3 py-1.5 text-[11px] text-warn">
            <span>{t.appModalBackendStopped}</span>
            <button
              type="button"
              disabled={restarting}
              onClick={() => { void handleRestartBackend(); }}
              className="shrink-0 rounded border border-warn-bg px-2 py-0.5 text-[10px] font-medium text-warn hover:border-warn hover:text-fg disabled:cursor-not-allowed disabled:opacity-60"
            >
              {restarting ? t.appDockStarting : t.appModalRestartBackend}
            </button>
          </div>
        )}

        {backendStopped && backendError && (
          <div role="alert" className="mx-3 mt-2 rounded-lg bg-danger-bg px-3 py-1.5 text-[11px] text-danger">
            {backendError}
          </div>
        )}
        {issue && (
          <div role="alert" className="mx-3 mt-2 rounded-lg bg-danger-bg px-3 py-1.5 text-[11px] text-danger">
            {t[issue]}
          </div>
        )}
        {showDetails && (
          <div className="shrink-0 border-b border-line px-3 py-1.5">
            {effectiveAccess && (
              <div className="mb-1 flex flex-wrap items-center gap-1">
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[9px] text-accent-text font-mono">
                  {t.appModalInfoLocal}: {effectiveAccess.local}
                </span>
                <span className="rounded bg-accent-soft px-1.5 py-0.5 text-[9px] text-accent-text font-mono">
                  {t.appModalInfoNetwork}: {effectiveAccess.network ? t.appModalNetworkOn : t.appModalNetworkOff}
                </span>
              </div>
            )}
            {manifest?.agents && manifest.agents.length > 0 ? (
              <div className="flex flex-col gap-0.5">
                {manifest.agents.map((a) => (
                  <div key={a.name} className="text-[10px] text-fg-muted">
                    {'🤖'} {a.name}{a.model ? ` (${a.model})` : ''}
                    {a.tools && a.tools.length > 0 && ` · tools: ${a.tools.join(', ')}`}
                    {a.maxToolRounds && ` · maxRounds: ${a.maxToolRounds}`}
                  </div>
                ))}
              </div>
            ) : (
              !effectiveAccess && (
                <div className="text-[10px] text-fg-dim">{t.appModalNoAccessMeta}</div>
              )
            )}
          </div>
        )}

        {showConsole && (
          <div className="max-h-40 shrink-0 overflow-y-auto border-b border-line bg-base px-3 py-1.5 font-mono text-[10px] text-fg-muted">
            {consoleLogs.length === 0 ? (
              <div className="text-fg-dim">{t.appModalConsoleEmpty}</div>
            ) : (
              consoleLogs.map((entry, index) => (
                <div
                  key={`${entry.ts}-${index}`}
                  className={
                    entry.level === 'error'
                      ? 'text-danger'
                      : entry.level === 'warn'
                        ? 'text-warn'
                        : 'text-fg-muted'
                  }
                >
                  [{entry.level}] {entry.message}
                </div>
              ))
            )}
          </div>
        )}
      </div>
      <div className="min-h-0 flex-1 bg-white">
        <iframe key={documentKey} {...frame} tabIndex={0} className="h-full w-full border-0" />
      </div>
    </div>
  );
}
