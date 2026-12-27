import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { createId } from '../utils/createId';
import { pathsEquivalent, pathUnderDir } from '../utils/pathComparison';

export interface ExternalAccessRequest {
  id: string;
  path: string;
  operation: 'read' | 'list' | 'write' | 'execute';
  workspacePath?: string;
  allowFile?: boolean;
  /** 缺省 'externalPath'。'dangerousCommand'：高危命令一次性确认
   *  （path 承载命令文本；批准只对当次调用生效，绝不产生持久授权）。 */
  kind?: 'externalPath' | 'dangerousCommand';
  /** dangerousCommand 专用：完整命令行与风险说明（弹窗展示）。 */
  command?: string;
  reason?: string;
}

export interface ExternalAccessResponse {
  approved: boolean;
  scope: 'directory' | 'file';
}

interface ExternalAccessPolicyPayload {
  yolo: boolean;
  allowedDirs: string[];
  allowedFiles: string[];
}

interface PermissionWaiter {
  signal?: AbortSignal;
  resolve: (value: ExternalAccessResponse) => void;
  reject: (reason: unknown) => void;
}

interface PendingExternalRequest {
  request: ExternalAccessRequest;
  responding: boolean;
  waiters: Set<PermissionWaiter>;
}

function normalizePathDots(p: string): string {
  const rawPath = p.replace(/\\/g, '/');
  const isDrivePath = /^[A-Za-z]:\//.test(rawPath);
  const isUncPath = rawPath.startsWith('//');
  const isAbsolute = rawPath.startsWith('/') || isDrivePath;
  const prefix = isDrivePath
    ? rawPath.slice(0, 2)
    : isUncPath
      ? '//'
      : isAbsolute
        ? '/'
        : '';
  const pathWithoutPrefix = isDrivePath
    ? rawPath.slice(2)
    : isUncPath
      ? rawPath.slice(2)
      : isAbsolute
        ? rawPath.slice(1)
        : rawPath;
  const parts = pathWithoutPrefix.split('/').filter(Boolean);
  const result: string[] = [];
  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      if (result.length > 0 && result[result.length - 1] !== '..') {
        result.pop();
      } else if (!isAbsolute) {
        result.push('..');
      }
    } else {
      result.push(part);
    }
  }
  return prefix + (prefix && !prefix.endsWith('/') ? '/' : '') + result.join('/');
}

export function getDirname(p: string): string {
  const normalized = normalizePathDots(p);
  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash <= 0) return '/';
  return normalized.slice(0, lastSlash);
}

/** A file grant must never implicitly authorize a complete volume or network share. */
export function externalGrantDirectory(request: ExternalAccessRequest): string | null {
  if (request.operation === 'list' || request.operation === 'execute') return request.path;
  const dir = getDirname(request.path);
  // getDirname strips the final slash, including on drive roots such as C:/.
  const isRoot = dir === '/' || /^(?:\/\/\?\/)?[a-z]:$/i.test(dir) ||
    /^\/\/(?:\?\/UNC\/)?[^/]+\/[^/]+$/i.test(dir);
  return isRoot ? null : dir;
}

export function isAbsolutePath(p: string): boolean {
  const normalized = p.replace(/\\/g, '/');
  return normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized);
}

interface PermissionStoreState {
  pendingRequest: ExternalAccessRequest | null;
  allowedExternalDirs: string[];
  allowedExternalFiles: string[];
  yolo: boolean;

  hydratePolicy: () => Promise<void>;
  setYolo: (enabled: boolean) => Promise<void>;
  requestExternalAccess: (
    path: string,
    operation: ExternalAccessRequest['operation'],
    workspacePath?: string,
    allowFile?: boolean,
    signal?: AbortSignal,
  ) => Promise<ExternalAccessResponse>;
  respondToExternalAccess: (
    approved: boolean,
    scope: 'directory' | 'file',
    requestId?: string,
  ) => Promise<void>;
  requestDangerousCommand: (
    command: string,
    reason: string,
    workspacePath?: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  isExternalPathAllowed: (path: string) => boolean;
  addAllowedDir: (dir: string) => void;
  addAllowedFile: (file: string) => void;
  clearAllowlist: () => Promise<void>;
}

const pendingQueue: PendingExternalRequest[] = [];
let policyHydration: Promise<void> | null = null;
const permissionWaitListeners = new Set<(waiting: boolean) => void>();

export function subscribePermissionWait(listener: (waiting: boolean) => void): () => void {
  permissionWaitListeners.add(listener);
  return () => permissionWaitListeners.delete(listener);
}

export function isPermissionWaitActive(): boolean {
  return pendingQueue.length > 0;
}

/** 取消排队中的外部访问请求。
 *
 *  默认（destroy/完整 cancel）：全部拒绝。
 *  `onlyUntracked: true`（cancelSession/cancelAppAgent 等按运行取消）：
 *  只拒绝未绑定工具 AbortSignal 的请求——绑定了 signal 的请求属于仍在
 *  运行的其它执行（聊天回合与 papr app-agent 可并发），由各自的 signal
 *  abort 时精确回收，全局取消不得连带误伤。 */
export function cancelExternalAccessRequests(
  reason: unknown = new DOMException('权限请求已取消', 'AbortError'),
  options?: { onlyUntracked?: boolean },
): void {
  for (const entry of [...pendingQueue]) {
    for (const waiter of entry.waiters) {
      if (options?.onlyUntracked && waiter.signal) continue;
      entry.waiters.delete(waiter);
      waiter.reject(reason);
    }
    if (entry.waiters.size === 0) removePrompt(entry);
  }
}

function publishPermissionWait(waiting: boolean): void {
  for (const listener of permissionWaitListeners) {
    listener(waiting);
  }
}

function currentPendingRequest(): ExternalAccessRequest | null {
  return pendingQueue[0]?.request ?? null;
}

function removePrompt(entry: PendingExternalRequest): boolean {
  const index = pendingQueue.indexOf(entry);
  if (index < 0) return false;
  pendingQueue.splice(index, 1);
  if (index === 0) usePermissionStore.setState({ pendingRequest: currentPendingRequest() });
  if (!pendingQueue.length) publishPermissionWait(false);
  return true;
}

/** Identical path requests may share a decision, but each tool owns its cancellation. */
function requestDecision(
  request: Omit<ExternalAccessRequest, 'id'>,
  signal?: AbortSignal,
): Promise<ExternalAccessResponse> {
  const abortReason = () => signal?.reason instanceof Error
    ? signal.reason : new DOMException('权限请求已取消', 'AbortError');
  if (signal?.aborted) return Promise.reject(abortReason());

  const existing = request.kind === 'dangerousCommand' ? undefined : pendingQueue.find(({ request: other }) =>
    other.kind !== 'dangerousCommand' && other.path === request.path && other.operation === request.operation &&
    other.workspacePath === request.workspacePath && other.allowFile === request.allowFile,
  );
  const entry = existing ?? {
    request: { ...request, id: createId() },
    responding: false,
    waiters: new Set<PermissionWaiter>(),
  };
  return new Promise((resolve, reject) => {
    const abort = () => {
      entry.waiters.delete(waiter);
      waiter.reject(abortReason());
      if (!entry.waiters.size) removePrompt(entry);
    };
    const waiter: PermissionWaiter = {
      signal,
      resolve: (result) => {
        signal?.removeEventListener('abort', abort);
        resolve(result);
      },
      reject: (reason) => {
        signal?.removeEventListener('abort', abort);
        reject(reason);
      },
    };
    entry.waiters.add(waiter);
    signal?.addEventListener('abort', abort, { once: true });
    if (!existing && pendingQueue.push(entry) === 1) {
      usePermissionStore.setState({ pendingRequest: entry.request });
      publishPermissionWait(true);
    }
  });
}

function applyPolicy(
  set: (state: Partial<PermissionStoreState>) => void,
  policy: ExternalAccessPolicyPayload,
): void {
  set({
    yolo: policy.yolo === true,
    allowedExternalDirs: (policy.allowedDirs ?? []).map(normalizePathDots),
    allowedExternalFiles: (policy.allowedFiles ?? []).map(normalizePathDots),
  });
}

export const usePermissionStore = create<PermissionStoreState>((set, get) => ({
  pendingRequest: null,
  allowedExternalDirs: [],
  allowedExternalFiles: [],
  yolo: false,

  hydratePolicy: async () => {
    if (!policyHydration) {
      policyHydration = invoke<ExternalAccessPolicyPayload>('get_external_access_policy')
        .then((policy) => applyPolicy(set, policy))
        .catch((error) => {
          console.warn('无法加载外部文件访问策略:', error);
        })
        .finally(() => {
          policyHydration = null;
        });
    }
    await policyHydration;
  },

  setYolo: async (enabled: boolean) => {
    const policy = await invoke<ExternalAccessPolicyPayload>('set_external_access_yolo', {
      enabled,
    });
    applyPolicy(set, policy);
  },

  requestExternalAccess: (rawPath, operation, workspacePath, allowFile = true, signal) =>
    requestDecision({
      path: normalizePathDots(rawPath), operation, allowFile,
      ...(workspacePath ? { workspacePath } : {}),
    }, signal),

  requestDangerousCommand: async (command, reason, workspacePath, signal) => {
    const result = await requestDecision({
      path: command, operation: 'execute', kind: 'dangerousCommand',
      command, reason, allowFile: false,
      ...(workspacePath ? { workspacePath } : {}),
    }, signal);
    return result.approved;
  },

  respondToExternalAccess: async (approved, scope, requestId) => {
    const entry = pendingQueue[0];
    if (!entry || entry.responding || (requestId !== undefined && requestId !== entry.request.id)) return;
    entry.responding = true;
    let grantScope = scope;

    try {
      // dangerousCommand 的一次性确认绝不落盘持久授权（grant 仅外部路径）。
      if (approved && entry.request.kind !== 'dangerousCommand') {
        const directory = scope === 'directory' ? externalGrantDirectory(entry.request) : null;
        grantScope = directory === null ? 'file' : 'directory';
        const policy = await invoke<ExternalAccessPolicyPayload>('grant_external_access', {
          workspacePath: entry.request.workspacePath,
          rawPath: directory ?? entry.request.path,
          scope: grantScope,
        });
        // Cancellation may have removed this request during the IPC call.
        if (pendingQueue[0] !== entry) return;
        applyPolicy(set, policy);
      }
    } catch (error) {
      if (removePrompt(entry)) {
        for (const waiter of entry.waiters) waiter.reject(error);
      }
      return;
    }
    if (removePrompt(entry)) {
      for (const waiter of entry.waiters) waiter.resolve({ approved, scope: grantScope });
    }
  },

  isExternalPathAllowed: (rawPath: string) => {
    const normalized = normalizePathDots(rawPath);
    if (get().yolo) return true;
    const { allowedExternalDirs, allowedExternalFiles } = get();
    for (const dir of allowedExternalDirs) {
      // 平台感知大小写：macOS/Windows 上同一目录的不同大小写写法必须放行
      // （否则用户授权 /Users/EXAMPLE/x 后 /Users/example/x 仍被误拒）。
      if (pathUnderDir(normalized, dir)) return true;
    }
    for (const file of allowedExternalFiles) {
      if (pathsEquivalent(normalized, file)) return true;
    }
    return false;
  },

  addAllowedDir: (dir: string) => {
    const normalized = normalizePathDots(dir);
    const { allowedExternalDirs } = get();
    if (!allowedExternalDirs.includes(normalized)) {
      set({ allowedExternalDirs: [...allowedExternalDirs, normalized] });
    }
  },

  addAllowedFile: (file: string) => {
    const normalized = normalizePathDots(file);
    const { allowedExternalFiles } = get();
    if (!allowedExternalFiles.includes(normalized)) {
      set({ allowedExternalFiles: [...allowedExternalFiles, normalized] });
    }
  },

  clearAllowlist: async () => {
    const policy = await invoke<ExternalAccessPolicyPayload>('clear_external_access_grants');
    applyPolicy(set, policy);
  },
}));
