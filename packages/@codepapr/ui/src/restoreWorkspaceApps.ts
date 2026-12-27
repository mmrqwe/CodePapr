import { invoke } from '@tauri-apps/api/core';
import { useAgentStore } from './store/agentStore';
import { useAppRuntimeStore } from './store/appRuntimeStore';
import { mountDiscoveredApp, reconnectBackendInQueue, type DiscoveredApp, type MountApp } from './papr/discoveredApps';
import { watchPermissionChanges } from './papr/watchPermissionChanges';
import { loadPluginUi } from './papr/pluginUiStorage';
import {
  appCatalogRevision, appChangedSince, appProcessScope, beginAppWorkspace, queueAppOperation, registerAppWorkspace,
} from './papr/appWorkspaceLifecycle';
import type { PreviewProcess } from './utils/loopbackPreview';
import { stopManagedProcess } from './utils/stopManagedProcess';

/** 同步清除旧界面，随后恢复新项目。同名原生映射通过队列串行，不阻塞其它应用。 */
export function switchWorkspaceApps(workspacePath: string): () => void {
  const lifetime = beginAppWorkspace();
  watchPermissionChanges(workspacePath, lifetime.signal);
  const { apps, clearApps, mountApp } = useAppRuntimeStore.getState();
  clearApps();
  for (const { appId, pid, processScope } of apps) {
    void queueAppOperation(appId, async () => {
      await Promise.allSettled([
        invoke('unregister_app_workspace', { appId }),
        ...(pid ? [stopManagedProcess(pid, 'workspace-change-effect', undefined, processScope)] : []),
      ]);
    });
  }
  void restoreWorkspaceApps(workspacePath, mountApp, lifetime.signal);
  return () => lifetime.abort();
}

export async function restoreWorkspaceApps(
  workspacePath: string,
  mountApp: MountApp,
  signal?: AbortSignal,
): Promise<void> {
  const isCurrent = () => !signal?.aborted && useAgentStore.getState().workspacePath === workspacePath;
  const scanRevision = appCatalogRevision();
  try {
    const discovered = await invoke<DiscoveredApp[]>(
      'scan_workspace_apps',
      { workspacePath },
    );
    if (!isCurrent()) return;
    const pluginUi = await loadPluginUi(workspacePath);
    if (!isCurrent()) return;
    useAppRuntimeStore.getState().hydratePluginUi(pluginUi);
    const mounted: DiscoveredApp[] = [];
    for (const app of discovered) {
      if (!isCurrent()) return;
      const registered = await registerAppWorkspace({
        appId: app.app_id,
        workspacePath,
        manifestJson: app.manifest_json ?? undefined,
      }, () => isCurrent() && !appChangedSince(app.app_id, scanRevision)).catch(() => false);
      if (!isCurrent()) return;
      if (!registered) continue;
      mountDiscoveredApp(app, mountApp, true);
      if (app.command) mounted.push(app);
    }

    // WebView 重载后 Rust 进程注册表仍在，按应用规范目录恢复实际分配的端口。
    try {
      if (!mounted.length) return;
      const procs = await invoke<PreviewProcess[]>(
        'list_background_processes',
        appProcessScope(workspacePath),
      );
      for (const app of mounted) {
        if (!isCurrent()) return;
        await queueAppOperation(app.app_id, () =>
          reconnectBackendInQueue(app, procs, workspacePath, () => isCurrent() && !appChangedSince(app.app_id, scanRevision)),
        ).catch(() => undefined);
      }
    } catch {
      // 对账失败不影响应用列表恢复
    }
  } catch {
    // 扫描失败不影响正常使用
  }
}
