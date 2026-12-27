import { invoke } from '@tauri-apps/api/core';
import { stopManagedProcess } from '../utils/stopManagedProcess';

// 原生应用映射只以 appId 为键。同名应用跨项目切换时，注册、注销和删除必须按顺序执行。
const pending = new Map<string, Promise<void>>();
const launches = new Map<string, AbortController>();
const replacing = new Set<string>();
const changedAt = new Map<string, number>();
let revision = 0;
let lifetime = new AbortController();

export type AppProcessScope = {
  workspacePath: string;
  startedAt?: number;
};

/** 仅进程注册表使用全局键。普通工作区参数（包括启动命令）仍传真实路径。 */
export function appProcessScope(workspacePath: string, startedAt?: number): AppProcessScope {
  return { workspacePath: workspacePath || '__global__', ...(startedAt === undefined ? {} : { startedAt }) };
}

export function beginAppWorkspace(): AbortController {
  lifetime.abort();
  lifetime = new AbortController();
  changedAt.clear();
  return lifetime;
}

export function appWorkspaceSignal(): AbortSignal {
  return lifetime.signal;
}

/** 扫描或读取清单时记录版本，避免把升级前的内容重新注册。 */
export function appCatalogRevision(): number {
  return revision;
}

export function appChangedSince(appId: string, before: number): boolean {
  return (changedAt.get(appId) ?? 0) > before;
}

/** 在同名操作队列内替换当前生效的副本。隐藏副本的更新不会打断它。 */
export async function replaceVisibleApp<T>(appId: string, operation: () => Promise<T>): Promise<T> {
  const owner = lifetime;
  replacing.add(appId);
  launches.get(appId)?.abort();
  try {
    const result = await operation();
    if (!owner.signal.aborted) changedAt.set(appId, ++revision);
    return result;
  } finally {
    replacing.delete(appId);
  }
}

export function queueAppOperation<T>(appId: string, operation: () => Promise<T>): Promise<T> {
  const next = (pending.get(appId) ?? Promise.resolve()).then(operation);
  const cleanup = () => {
    if (pending.get(appId) === tail) pending.delete(appId);
  };
  const tail = next.then(cleanup, cleanup);
  pending.set(appId, tail);
  return next;
}

/** 调用方已在同名应用队列中，禁止再次入队等待自己。 */
export async function registerAppWorkspaceInQueue(
  params: { appId: string; workspacePath: string; manifestJson?: string },
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  await invoke('register_app_workspace', params);
  if (isCurrent()) return true;
  // 切走时该应用还没挂载，常规清理列表里没有它。先撤销再允许同名应用注册。
  await invoke('unregister_app_workspace', { appId: params.appId });
  return false;
}

export function registerAppWorkspace(
  params: Parameters<typeof registerAppWorkspaceInQueue>[0],
  isCurrent: () => boolean,
): Promise<boolean> {
  return queueAppOperation(params.appId, () => registerAppWorkspaceInQueue(params, isCurrent));
}

/** 启动中的进程尚无 store 记录，切换项目、删除或取消工具时由启动方收回。 */
export async function withAppLaunch<T>(
  appId: string,
  request: AbortSignal | undefined,
  run: (signal: AbortSignal, onSpawn: (pid: number, scope: AppProcessScope) => void, cancel: () => void) => Promise<T>,
  onReady?: (result: T) => void,
): Promise<T> {
  const workspace = appWorkspaceSignal();
  workspace.throwIfAborted();
  request?.throwIfAborted();
  if (replacing.has(appId)) throw new Error(`应用 '${appId}' 正在更新，请稍后重试`);
  const previous = launches.get(appId);
  if (previous && !previous.signal.aborted) throw new Error(`应用 '${appId}' 后端正在启动`);

  const controller = new AbortController();
  const cancel = () => controller.abort();
  launches.set(appId, controller);
  workspace.addEventListener('abort', cancel);
  request?.addEventListener('abort', cancel);
  let spawned: { pid: number; scope: AppProcessScope } | undefined;
  try {
    const result = await run(controller.signal, (pid, scope) => { spawned = { pid, scope }; }, cancel);
    controller.signal.throwIfAborted();
    onReady?.(result);
    return result;
  } catch (error) {
    if (spawned) {
      const source = controller.signal.aborted ? 'app-launch-cancelled' : 'app_start-failure';
      await stopManagedProcess(spawned.pid, source, undefined, spawned.scope).catch(() => undefined);
    }
    throw error;
  } finally {
    workspace.removeEventListener('abort', cancel);
    request?.removeEventListener('abort', cancel);
    if (launches.get(appId) === controller) launches.delete(appId);
  }
}
