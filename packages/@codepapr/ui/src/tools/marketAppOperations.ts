import { invoke } from '@tauri-apps/api/core';
import { sha256 } from '@codepapr/common';
import { APP_LOCK_WARNING, APP_REFRESH_WARNING, type AppInstallScope, type PaprAppListing } from '../utils/marketAppTypes';
import { updateAppLockEntry, type AppLockEntry } from '../utils/appsLock';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { appWorkspaceSignal, queueAppOperation, replaceVisibleApp } from '../papr/appWorkspaceLifecycle';
import { refreshDiscoveredAppInQueue, type DiscoveredApp } from '../papr/discoveredApps';
import { enqueueProjectStateSave } from '../utils/projectStorage';
import { stopAppBackendInQueue } from '../papr/appBackend';
import { encodeAsset, type AppInstallFile } from './marketAppDownload';

/** D-16：锁记录构造（纯函数便于测试）。listing 自带的逐文件 sha256 优先，
 *  缺失的按实际下载内容计算（registry 补全字段后即为完整性基准）。 */
export function buildAppLockEntry(
  listing: PaprAppListing,
  scope: AppInstallScope,
  files: AppInstallFile[],
): AppLockEntry {
  const hashes: Record<string, string> = Object.create(null);
  for (const file of files) {
    const declared = listing.sha256?.[file.relativePath];
    hashes[file.relativePath] = declared && declared.trim() ? declared : sha256(file.content);
  }
  return {
    listingId: listing.id,
    version: listing.version,
    source: 'mmrqwe/codepapr-apps',
    scope,
    files: hashes,
    installedAt: Date.now(),
  };
}

/** 锁文件写在项目 `.CodePapr/apps-lock.json`；无工作区（纯 global）时跳过，
 *  更新判定回退 manifest 旧口径。 */
async function recordInstalledAppLock(
  workspacePath: string | null | undefined,
  listing: PaprAppListing,
  scope: AppInstallScope,
  files: AppInstallFile[],
): Promise<void> {
  const ws = workspacePath?.trim();
  if (!ws) return;
  await enqueueProjectStateSave(ws, () => updateAppLockEntry(invoke, ws, listing.id, current =>
    scope === 'global' && current?.scope === 'workspace' ? current : buildAppLockEntry(listing, scope, files)));
}

async function clearAppLockEntry(
  workspacePath: string | null | undefined,
  appId: string,
  scope: AppInstallScope,
): Promise<void> {
  const ws = workspacePath?.trim();
  if (!ws) return;
  await enqueueProjectStateSave(ws, () => updateAppLockEntry(invoke, ws, appId, current =>
    current?.scope === scope ? undefined : current));
}

// 网络下载不占用应用队列。同一目标较新的操作可以作废尚未提交的下载。
const downloads = new Map<string, AbortController>();
function targetKey(appId: string, scope: AppInstallScope, workspacePath?: string | null): string {
  return JSON.stringify([appId, scope, scope === 'workspace' ? workspacePath : null]);
}

export function beginAppDownload(
  appId: string, scope: AppInstallScope, workspacePath: string | undefined | null, lifetime: AbortSignal,
) {
  const key = targetKey(appId, scope, workspacePath);
  downloads.get(key)?.abort();
  const controller = new AbortController();
  downloads.set(key, controller);
  const cancel = () => controller.abort();
  if (lifetime.aborted) cancel();
  else lifetime.addEventListener('abort', cancel, { once: true });
  return {
    signal: controller.signal,
    finish() {
      lifetime.removeEventListener('abort', cancel);
      if (downloads.get(key) !== controller) return false;
      downloads.delete(key);
      return !controller.signal.aborted;
    },
  };
}

/** 启动扫描可能尚未挂载，不能把暂时为空的运行列表当作项目副本不存在。 */
async function visibleScopeOnDisk(appId: string, workspacePath?: string | null) {
  if (!workspacePath) return;
  const apps = await invoke<DiscoveredApp[]>('scan_workspace_apps', { workspacePath });
  if (!Array.isArray(apps)) return;
  const app = apps.find((entry) => entry.app_id === appId);
  if (app) return app.scope ?? 'workspace';
}

export function commitMarketInstall(
  listing: PaprAppListing, files: AppInstallFile[], scope: AppInstallScope, workspacePath: string,
  lifetime: AbortSignal, warnings: string[],
): Promise<string> {
  const { id: appId } = listing;
  return queueAppOperation(appId, async () => {
    lifetime.throwIfAborted();
    const visible = useAppRuntimeStore.getState().apps.find((app) => app.appId === appId);
    const write = () => invoke<string>('papr_install_app_files', {
      workspacePath: workspacePath || null, scope, appId,
      files: files.map((f) => ({ relative_path: f.relativePath, content: encodeAsset(f.content) })),
    });
    // 本地副本优先。安装隐藏的全局副本不修改前台清单、运行态或项目锁。
    if (scope === 'global') {
      const current = visible ? visible.scope ?? 'workspace' : await visibleScopeOnDisk(appId, workspacePath);
      lifetime.throwIfAborted();
      if (current === 'workspace') return write();
    }

    return replaceVisibleApp(appId, async () => {
      const targetDir = await write();
      if (!lifetime.aborted) {
        // 发布时宿主停止了目标目录进程并忘记端口。先失效旧进程，即使重新扫描失败。
        if (visible?.pid || visible?.url) {
          useAppRuntimeStore.getState().setAppStopped(appId, { portCleared: true });
        }
      }
      try {
        await recordInstalledAppLock(workspacePath, listing, scope, files);
      } catch {
        warnings.push(APP_LOCK_WARNING);
      }
      try {
        await refreshDiscoveredAppInQueue(workspacePath, appId, lifetime, scope);
      } catch {
        // 本地安装成功后，旧的全局页面不能继续接收当前项目的事件。
        if (!lifetime.aborted && visible && (visible.scope ?? 'workspace') !== scope) {
          useAppRuntimeStore.getState().closeApp(appId);
        }
        warnings.push(APP_REFRESH_WARNING);
      }
      return targetDir;
    });
  });
}

export async function uninstallMarketApp(options: {
  appId: string;
  scope: AppInstallScope;
  workspacePath?: string | null;
  purgeData?: boolean;
}): Promise<{ ok: boolean; error?: string; warnings?: string[] }> {
  const warnings: string[] = [];
  const { appId, scope, workspacePath, purgeData } = options;
  const lifetime = appWorkspaceSignal();
  downloads.get(targetKey(appId, scope, workspacePath))?.abort();
  try {
    await queueAppOperation(appId, async () => {
      lifetime.throwIfAborted();
      // 必须在队列内重新确认可见副本，先前的安装可能刚刚改变了作用域。
      const visible = useAppRuntimeStore.getState().apps.find((app) => app.appId === appId);
      const current = visible ? visible.scope ?? 'workspace' : await visibleScopeOnDisk(appId, workspacePath);
      lifetime.throwIfAborted();
      const removingVisible = !current || current === scope;
      const remove = async () => {
        if (removingVisible && visible?.pid) {
          await stopAppBackendInQueue(visible, 'market-uninstall');
        }
        lifetime.throwIfAborted();
        await invoke('papr_uninstall_app', {
          workspacePath: workspacePath || null, scope, appId, removeData: !!purgeData,
        });
        await clearAppLockEntry(workspacePath, appId, scope).catch(() => warnings.push(APP_LOCK_WARNING));
        if (removingVisible && !lifetime.aborted) {
          useAppRuntimeStore.getState().closeApp(appId);
          await refreshDiscoveredAppInQueue(workspacePath || '', appId, lifetime)
            .catch(() => warnings.push(APP_REFRESH_WARNING));
        }
      };
      if (removingVisible) await replaceVisibleApp(appId, remove);
      else await remove();
    });
    return warnings.length ? { ok: true, warnings } : { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
