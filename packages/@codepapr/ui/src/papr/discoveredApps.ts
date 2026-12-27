import { invoke } from '@tauri-apps/api/core';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { appProcessScope, appWorkspaceSignal, registerAppWorkspaceInQueue } from './appWorkspaceLifecycle';
import { loadAppPermissions, usePermissionStore } from './permissionStore';
import { resolveEffectiveAccess } from './levelGrants';
import { normalizeWorkspaceId } from './projectRecordScope';
import { findPreviewProcessForPort, loopbackPort, processPreviewUrl, type PreviewProcess } from '../utils/loopbackPreview';
import {
  isPluginManifest, pluginIsEnabled, pluginShouldAutostartOverlay, readAppManifest, resolvePaprEntryFile,
} from './pluginSurface';

export interface DiscoveredApp {
  app_id: string;
  appDir?: string;
  title: string;
  manifest_json: string | null;
  command: string | null;
  args: string[] | null;
  port: number | null;
  icon: string | null;
  scope?: 'workspace' | 'global';
}

export type MountApp = ReturnType<typeof useAppRuntimeStore.getState>['mountApp'];

/** 启动扫描与市场安装使用相同的入口文件、图标和插件布局规则。 */
export function mountDiscoveredApp(app: DiscoveredApp, mount: MountApp, silent: boolean): void {
  const appId = app.app_id;
  const manifestJson = app.manifest_json ?? undefined;
  const manifest = readAppManifest({ manifestJson });
  const icon = app.icon?.trim() || (typeof manifest?.icon === 'string' ? manifest.icon.trim() : '');
  const scope = app.scope === 'global' ? 'global' : 'workspace';
  const base = scope === 'global' ? '~/.codepapr/apps' : '.CodePapr/apps';
  mount({
    appId, title: app.title || appId, icon: icon || undefined, html: '',
    filePath: `${base}/${appId}/${resolvePaprEntryFile(manifest)}`,
    manifestJson, scope, appDir: app.appDir,
    command: app.command ?? undefined, args: app.args ?? undefined, port: app.port ?? undefined,
  }, { silent });
  if (!isPluginManifest(manifest)) return;
  const runtime = useAppRuntimeStore.getState();
  const chrome = runtime.pluginChrome[appId];
  if (!pluginIsEnabled(manifest, chrome)) return;
  // 冷启动只恢复明确可见的插件，用户主动安装时遵循清单的自动打开选项。
  const visible = silent ? chrome?.visible === true : pluginShouldAutostartOverlay(manifest, chrome);
  if (visible) runtime.pinPlugin(appId, { silent });
  else runtime.enablePlugin(appId, { silent });
}

/** 同一目录下已运行的后端可能使用备用端口，重新登记实际端口。调用方已持有同名队列。 */
export async function reconnectBackendInQueue(
  app: DiscoveredApp, procs: PreviewProcess[], workspacePath: string, isCurrent: () => boolean, requireDirectory = false,
): Promise<void> {
  if (!isCurrent() || !app.command) return;
  const match = findPreviewProcessForPort(procs, app.port, app.appDir);
  if (!match || (requireDirectory && !match.appDir)) return;
  const url = processPreviewUrl(match);
  const port = loopbackPort(url);
  if (!url || !port) return;
  // 恢复进程和首次启动应遵循同一份已确认的应用权限。读取失败不可按“无覆盖”放行。
  const settings = usePermissionStore.getState().appSettings
    ?? await loadAppPermissions(appWorkspaceSignal()).catch(() => null);
  if (!isCurrent()) return;
  const manifest = readAppManifest({ manifestJson: app.manifest_json ?? undefined });
  const workspace = normalizeWorkspaceId(workspacePath);
  const access = settings && resolveEffectiveAccess(manifest, settings, app.app_id, workspace);
  if (!access || access.local === 'none') {
    if (match.appDir) await invoke('unregister_app_backend_port', { appId: app.app_id });
    return;
  }
  if (match.appDir) {
    await invoke('register_app_backend_port', { appId: app.app_id, port });
    const latest = usePermissionStore.getState().appSettings;
    const current = latest && resolveEffectiveAccess(manifest, latest, app.app_id, workspace);
    if (!isCurrent() || current?.local !== access.local || current.network !== access.network) {
      await invoke('unregister_app_backend_port', { appId: app.app_id });
      return;
    }
  }
  useAppRuntimeStore.getState().setAppRunning(app.app_id, match.pid, url, appProcessScope(workspacePath, match.startedAt));
}

/** 市场持有同名队列，直接注册，无需重复排队。卸载后可能露出另一作用域的同名副本。 */
export async function refreshDiscoveredAppInQueue(
  workspacePath: string, appId: string, signal: AbortSignal, installedScope?: DiscoveredApp['scope'],
): Promise<void> {
  if (signal.aborted) return;
  const discovered = await invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath });
  if (signal.aborted) return;
  const app = Array.isArray(discovered) ? discovered.find((item) => item.app_id === appId) : undefined;
  if (!app || (installedScope && app.scope && installedScope !== app.scope)) {
    if (installedScope) throw new Error(`安装后未找到对应应用副本: ${appId}`);
    return;
  }
  const registered = await registerAppWorkspaceInQueue({
    appId, workspacePath, manifestJson: app.manifest_json ?? undefined,
  }, () => !signal.aborted);
  if (registered && !signal.aborted) {
    mountDiscoveredApp(app, useAppRuntimeStore.getState().mountApp, !installedScope);
    if (!installedScope && app.command && app.appDir) {
      const procs = await invoke<PreviewProcess[]>('list_background_processes', appProcessScope(workspacePath));
      await reconnectBackendInQueue(app, procs, workspacePath, () => !signal.aborted, true);
    }
  }
}
