import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { usePermissionStore } from '../store/permissionStore';

const PERMISSION_EVENT = 'agent-runtime://permission-request';
const PERMISSION_CANCEL_EVENT = 'agent-runtime://permission-cancel';
const WORKSPACE_MUTATED_EVENT = 'agent-runtime://workspace-mutated';

interface PermissionRequestPayload {
  runtimeId: string;
  requestId: string;
  path: string;
  operation: 'read' | 'list' | 'write' | 'execute';
  workspacePath: string;
  exists: boolean;
  allowFile: boolean;
  /** 缺省 externalPath；dangerousCommand 时展示 command/reason，once-only。 */
  kind?: 'externalPath' | 'dangerousCommand';
  command?: string;
  reason?: string;
}

interface PermissionCancelPayload {
  runtimeId: string;
  requestId: string;
}

interface WorkspaceMutatedPayload {
  runtimeId: string;
  requestId?: string;
  paths: string[];
}

type Owner = {
  onWorkspaceMutated?: (paths: string[]) => void;
  ownsRequest?: (requestId: string) => boolean;
};
const bridges = new Map<string, ReturnType<typeof createBridge>>();

async function respond(payload: PermissionRequestPayload, signal: AbortSignal) {
  const { requestId, workspacePath } = payload;
  let approved = false;
  try {
    const store = usePermissionStore.getState();
    if (payload.kind === 'dangerousCommand') {
      approved = await store.requestDangerousCommand(
        payload.command ?? payload.path,
        payload.reason ?? '该命令具有破坏性，需用户确认。',
        workspacePath,
        signal,
      );
    } else {
      ({ approved } = await store.requestExternalAccess(
        payload.path, payload.operation, workspacePath, payload.allowFile, signal,
      ));
    }
  } catch {
    // A cancelled or failed prompt must fail closed.
  }
  // The store has already persisted the selected file or parent directory.
  // Replaying its scope here would grant the original tool path a second time.
  await invoke('agent_runtime_permission_respond', {
    requestId, approved: approved && !signal.aborted, scope: 'once',
  }).catch(() => undefined);
}

function createBridge(runtimeId: string) {
  const owners = new Set<Owner>();
  const controllers = new Map<string, AbortController>();
  const unlisteners: Array<() => void> = [];
  let closed = false;

  async function register<T extends { runtimeId: string }>(name: string, handle: (payload: T) => void) {
    const unlisten = await listen<T>(name, ({ payload }) => {
      if (!closed && payload.runtimeId === runtimeId) handle(payload);
    });
    if (closed) unlisten();
    else unlisteners.push(unlisten);
  }

  const ready = Promise.all([
    register<PermissionRequestPayload>(PERMISSION_EVENT, (payload) => {
      const { requestId } = payload;
      if (controllers.has(requestId)) return;
      const controller = new AbortController();
      controllers.set(requestId, controller);
      void respond(payload, controller.signal).finally(() => controllers.delete(requestId));
    }),
    register<PermissionCancelPayload>(PERMISSION_CANCEL_EVENT, ({ requestId }) => {
      controllers.get(requestId)?.abort();
    }),
    register<WorkspaceMutatedPayload>(WORKSPACE_MUTATED_EVENT, payload => {
      // Only older hosts omit requestId. A late or invalid ID must never
      // turn into a notification for a different workspace or App.
      const callbacks = new Set<(paths: string[]) => void>();
      for (const owner of owners) {
        if ('requestId' in payload && (typeof payload.requestId !== 'string' ||
            !payload.requestId.trim() || !owner.ownsRequest?.(payload.requestId))) continue;
        if (owner.onWorkspaceMutated) callbacks.add(owner.onWorkspaceMutated);
      }
      for (const notify of callbacks) notify(payload.paths);
    }),
  ]);

  function close() {
    closed = true;
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    for (const unlisten of unlisteners.splice(0)) unlisten();
  }

  return { owners, ready, close };
}

/** A shared Node process must show exactly one prompt per host request. */
export async function attachSidecarHostBridge(options: Owner & {
  runtimeId: string;
  signal?: AbortSignal;
}): Promise<() => void> {
  const { runtimeId, signal } = options;
  const bridge = bridges.get(runtimeId) ?? createBridge(runtimeId);
  bridges.set(runtimeId, bridge);
  const owner: Owner = { onWorkspaceMutated: options.onWorkspaceMutated, ownsRequest: options.ownsRequest };
  bridge.owners.add(owner);
  const release = () => {
    if (!bridge.owners.delete(owner)) return;
    signal?.removeEventListener('abort', release);
    if (bridge.owners.size > 0) return;
    bridges.delete(runtimeId);
    bridge.close();
  };
  if (signal?.aborted) release();
  else signal?.addEventListener('abort', release, { once: true });
  try {
    await bridge.ready;
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

export function _sidecarHostBridgeEventsForTest(): {
  permission: string;
  cancel: string;
  mutated: string;
} {
  return {
    permission: PERMISSION_EVENT,
    cancel: PERMISSION_CANCEL_EVENT,
    mutated: WORKSPACE_MUTATED_EVENT,
  };
}
