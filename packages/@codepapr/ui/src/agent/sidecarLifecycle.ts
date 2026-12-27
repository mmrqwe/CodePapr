import { invoke } from '@tauri-apps/api/core';

type Owner = () => void;
const owners = new Map<string, Set<Owner>>();
const stopping = new Set<string>();
let transition = Promise.resolve();

/** Serialize only the RPCs that can replace the shared Node process. */
function serialize<T>(action: () => Promise<T>): Promise<T> {
  const result = transition.then(action);
  transition = result.then(() => undefined, () => undefined);
  return result;
}

export function bounded<T>(work: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let abort: () => void;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    abort = () => reject(new DOMException('Sidecar detached', 'AbortError'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
  return Promise.race([work, limit]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  });
}

function stopIfIdle(runtimeId: string) {
  void serialize(async () => {
    // A late start can return an ID already claimed by a replacement.
    if (owners.has(runtimeId) || stopping.has(runtimeId)) return;
    stopping.add(runtimeId);
    const stopped = invoke('agent_runtime_stop', { runtimeId }).finally(() => stopping.delete(runtimeId));
    // Allow reconnect to a different host even if this RPC never replies.
    await bounded(stopped, 5_000, 'Sidecar stop');
  }).catch(() => undefined);
}

export function acquireRuntime(owner: Owner, signal: AbortSignal) {
  return serialize(async () => {
    if (signal.aborted) return null;
    const starting = invoke<string>('agent_runtime_start');
    let runtimeId: string;
    try {
      runtimeId = await bounded(starting, 120_000, 'Sidecar start', signal);
    } catch (error) {
      if (!signal.aborted || signal.reason === 'kill') void starting.then(stopIfIdle, () => undefined);
      throw error;
    }
    if (stopping.has(runtimeId)) throw new Error('Previous sidecar is still stopping');
    const clients = owners.get(runtimeId) ?? new Set<Owner>();
    clients.add(owner);
    owners.set(runtimeId, clients);
    return runtimeId;
  });
}

export function runtimeInUse(runtimeId: string) {
  return owners.has(runtimeId);
}

export function releaseRuntime(runtimeId: string, owner: Owner, kill: boolean, unresponsive: boolean) {
  const clients = owners.get(runtimeId);
  if (!clients?.delete(owner)) return;
  if (clients.size && !unresponsive) return;
  owners.delete(runtimeId);
  if (kill) stopIfIdle(runtimeId);
  // A confirmed missed heartbeat also invalidates idle owners, which do
  // not ping on their own and would otherwise retain a dead process.
  for (const notify of clients) notify();
}
