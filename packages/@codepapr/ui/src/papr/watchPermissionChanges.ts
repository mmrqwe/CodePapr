import type { PaprAppSettings } from '@codepapr/types';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { pushDebugLog } from '../store/debugLogStore';
import { toast } from '../store/toastStore';
import { syncRunningBackendsToAccess } from '../tools/appBackendLaunch';
import { appCatalogRevision, appChangedSince } from './appWorkspaceLifecycle';
import { resolveEffectiveAccess } from './levelGrants';
import { samePermissions } from './permissionEdits';
import { loadAppPermissions, usePermissionStore } from './permissionStore';
import { readAppManifest } from './pluginSurface';
import { normalizeWorkspaceId } from './projectRecordScope';

// The store changes both on a local save and when we discover an edit made in
// another process. Apply the same process/iframe lifecycle to both paths.
export function watchPermissionChanges(workspacePath: string, signal: AbortSignal) {
  if (signal.aborted) return;
  const workspaceId = normalizeWorkspaceId(workspacePath);
  const update = async (previous: PaprAppSettings, applied: PaprAppSettings) => {
    const revision = appCatalogRevision();
    const affected = useAppRuntimeStore.getState().apps.filter(app => {
      const manifest = readAppManifest(app);
      const before = resolveEffectiveAccess(manifest, previous, app.appId, workspaceId);
      const after = resolveEffectiveAccess(manifest, applied, app.appId, workspaceId);
      return before.local !== after.local || before.network !== after.network;
    });
    if (!affected.length) return;
    await syncRunningBackendsToAccess(previous, applied, workspacePath);
    if (signal.aborted || !samePermissions(usePermissionStore.getState().appSettings, applied)) return;
    for (const { appId } of affected) {
      if (!appChangedSince(appId, revision)) useAppRuntimeStore.getState().reloadApp(appId);
    }
  };
  const unsubscribe = usePermissionStore.subscribe(({ appSettings: next }, { appSettings: prev }) => {
    if (!prev || !next || samePermissions(prev, next)) return;
    void update(prev, next).catch(error => {
      if (!signal.aborted) toast.error(String(error));
    });
  });

  let refresh: AbortController | undefined;
  const focus = () => {
    if (!usePermissionStore.getState().appSettings) return;
    refresh?.abort();
    const request = new AbortController();
    refresh = request;
    void loadAppPermissions(request.signal).catch(error => {
      if (!request.signal.aborted) pushDebugLog('papr', `Failed to refresh application permissions: ${String(error)}`);
    });
  };
  if (typeof window !== 'undefined') window.addEventListener('focus', focus);
  signal.addEventListener('abort', () => {
    unsubscribe();
    refresh?.abort();
    if (typeof window !== 'undefined') window.removeEventListener('focus', focus);
  }, { once: true });
}
