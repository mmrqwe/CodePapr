import { invoke } from '@tauri-apps/api/core';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { loopbackPort } from '../utils/loopbackPreview';
import { stopManagedProcess } from '../utils/stopManagedProcess';
import type { Lang } from '../utils/i18n';
import {
  appCatalogRevision, appChangedSince, appWorkspaceSignal, queueAppOperation,
  replaceVisibleApp, type AppProcessScope,
} from './appWorkspaceLifecycle';

// The dock and window can hand off the same running instance mid-probe.
// A replacement, even with the same ID and PID, has a new store object.
const pending = new WeakMap<AppInstance, Promise<boolean>>();

export function hasAppBackendExited(app: AppInstance): Promise<boolean> {
  const existing = pending.get(app);
  if (existing) return existing;
  const workspace = appWorkspaceSignal();
  const check = invoke<boolean>('background_process_alive', { pid: app.pid }).then(alive => {
    // A listening IPv6 server can still leave the IPv4 port available.
    if (alive !== false || workspace.aborted || !useAppRuntimeStore.getState().apps.includes(app)) return false;
    return invoke<boolean>('check_port_available', { port: loopbackPort(app.url) ?? app.port });
  }).finally(() => pending.delete(app));
  pending.set(app, check);
  return check;
}

/** 在同名应用队列内调用。停机成功就清除端口和运行态，后续文件操作仍可能失败。 */
export async function stopAppBackendInQueue(
  app: AppInstance,
  source: string,
  target?: { pid?: number; processScope?: AppProcessScope; lang?: Lang },
): Promise<AppInstance | undefined> {
  const workspace = appWorkspaceSignal();
  const { appId } = app;
  const pid = target?.pid ?? app.pid;
  if (!pid) return;
  const current = () => useAppRuntimeStore.getState().apps.find((entry) => entry.appId === appId);
  const checkProcess = () => {
    workspace.throwIfAborted();
    const latest = current();
    if (!latest || latest.pid !== app.pid || latest.processScope !== app.processScope) {
      throw new Error('应用后端已变更，请重新选择');
    }
  };
  checkProcess();
  await stopManagedProcess(pid, source, target?.lang, target?.processScope ?? app.processScope);
  checkProcess();
  const portCleared = await invoke('unregister_app_backend_port', { appId }).then(() => true, () => false);
  checkProcess();
  useAppRuntimeStore.getState().setAppStopped(appId, { portCleared });
  return current();
}

/** 命令和面板共用同一条删除路径。删除失败保留注册信息，允许用户重试。 */
export async function deleteWorkspaceApp(app: AppInstance, source: string, signal?: AbortSignal): Promise<void> {
  const workspace = appWorkspaceSignal();
  const { appId } = app;
  const before = appCatalogRevision();
  await queueAppOperation(appId, async () => {
    workspace.throwIfAborted();
    signal?.throwIfAborted();
    if (appChangedSince(appId, before)) throw new Error('应用已变更，请重新选择');
    await replaceVisibleApp(appId, async () => {
      await stopAppBackendInQueue(app, source);
      workspace.throwIfAborted();
      signal?.throwIfAborted();
      await invoke('papr_delete_app', { appId });
      await invoke('unregister_app_workspace', { appId }).catch(() => undefined);
    });
  });
  workspace.throwIfAborted();
}
