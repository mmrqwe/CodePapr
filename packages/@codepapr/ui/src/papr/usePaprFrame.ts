import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useAgentStore } from '../store/agentStore';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { loopbackPort } from '../utils/loopbackPreview';
import { APP_IFRAME_SANDBOX, appDocumentUrl } from './appIframe';
import { readAppManifest, resolvePaprEntryFile } from './pluginSurface';
import { usePaprBridge } from './usePaprBridge';

/** Console and window state belong to the mounted copy, even for identical app IDs. */
export function appMountKey(app: AppInstance) {
  return JSON.stringify([app.appId, app.scope ?? 'workspace', app.appDir, app.filePath]);
}

function useAppHotReload(appId: string, global: boolean) {
  const workspacePath = useAgentStore(state => state.workspacePath);
  const reload = useAppRuntimeStore(state => state.reloadApp);
  useEffect(() => {
    if (!workspacePath && !global) return;
    let cancelled = false;
    let last = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const mtime = await invoke<number>('app_frontend_mtime', { workspacePath, appId });
        if (cancelled) return;
        if (last > 0 && mtime > last) reload(appId);
        if (mtime > 0) last = mtime;
      } catch {
        // A transient stat failure leaves the current document usable.
      }
      if (!cancelled) timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [appId, global, workspacePath, reload]);
}

type FrameIssue = 'appModalLoadFailed' | 'appModalSdkLoadFailed';
export type AppLogEntry = { level: string; message: string; ts: number };

export function usePaprFrame(app: AppInstance, onConsole?: (entry: AppLogEntry) => void) {
  const manifest = useMemo(() => readAppManifest(app), [app]);
  const src = appDocumentUrl(app.appId, resolvePaprEntryFile(manifest));
  const documentKey = JSON.stringify([src, app.updatedAt]);
  // The local endpoint is injected into the HTML. Changing the backend must
  // never discard a form by implicitly reloading the page.
  const port = loopbackPort(app.url) ?? app.port;
  const [loaded, setLoaded] = useState({ documentKey, port });
  useLayoutEffect(() => {
    if (loaded.documentKey !== documentKey) setLoaded({ documentKey, port });
  }, [loaded.documentKey, documentKey, port]);
  const changedPort = app.pid && loaded.documentKey === documentKey && loaded.port !== port;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const ready = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [issue, setIssue] = useState<FrameIssue | null>(null);
  const clearTimer = useCallback(() => clearTimeout(timer.current), []);
  const { postThemeNow, postWindowBounds, permissionsFailed } = usePaprBridge({
    iframeRef, appId: app.appId, documentKey, manifest, onConsole,
    onAppReady: (backendUrl) => {
      // Restoring a process can finish between navigation and SDK startup.
      // The reported port affects only this document's reload reminder.
      const servedPort = loopbackPort(backendUrl);
      if (servedPort && servedPort !== loaded.port) setLoaded({ documentKey, port: servedPort });
      ready.current = true;
      clearTimer();
      setIssue(null);
    },
  });
  useAppHotReload(app.appId, app.scope === 'global');

  // Track the actual document. Changing language must only translate an
  // existing warning, never re-arm the timer for an already running page.
  useLayoutEffect(() => {
    ready.current = false;
    setIssue(null);
    timer.current = setTimeout(() => setIssue('appModalLoadFailed'), 10_000);
    return clearTimer;
  }, [documentKey, clearTimer]);

  function onLoad() {
    clearTimer();
    postThemeNow();
    // Protocol error pages also trigger load. Only the SDK proves readiness.
    if (!ready.current) timer.current = setTimeout(() => setIssue('appModalSdkLoadFailed'), 2500);
  }

  function onError() {
    clearTimer();
    setIssue('appModalLoadFailed');
  }

  return {
    documentKey, manifest, postWindowBounds,
    issue: issue ?? (permissionsFailed ? 'appModalPermissionFailed' as const
      : changedPort ? 'appModalBackendChanged' as const : null),
    frame: { ref: iframeRef, src, title: app.title, sandbox: APP_IFRAME_SANDBOX, onLoad, onError },
  };
}
