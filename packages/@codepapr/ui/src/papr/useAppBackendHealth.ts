import { useEffect } from 'react';
import { hasAppBackendExited } from './appBackend';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { appWorkspaceSignal } from './appWorkspaceLifecycle';

/** Watch only the visible dock or fullscreen app. Neither frontend owns the process. */
export function useAppBackendHealth(target: AppInstance | AppInstance[] | null) {
  useEffect(() => {
    if (!target) return;
    const running = (Array.isArray(target) ? target : [target]).filter(app => app.pid && app.port);
    if (!running.length) return;
    const workspace = appWorkspaceSignal();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const current = (app: AppInstance) =>
      !disposed && !workspace.aborted && useAppRuntimeStore.getState().apps.includes(app);

    async function check(app: AppInstance) {
      if (!current(app)) return;
      if (await hasAppBackendExited(app) && current(app)) useAppRuntimeStore.getState().setAppStopped(app.appId);
    }

    async function poll() {
      // Failed probes are inconclusive. Wait for all of them before scheduling another round.
      await Promise.allSettled(running.map(check));
      if (!disposed && !workspace.aborted) timer = setTimeout(poll, 15_000);
    }
    timer = setTimeout(poll, 0);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [target]);
}
