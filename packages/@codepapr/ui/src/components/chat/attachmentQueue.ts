import { useSyncExternalStore } from 'react';
import { getActiveWorkspaceRevision, useAgentStore } from '../../store/agentStore';

type Job = {
  isValid: (state: ReturnType<typeof useAgentStore.getState>) => boolean;
  read: (signal: AbortSignal) => Promise<void>;
  onError: (error?: unknown) => void;
};

type Queue = { controller: AbortController; jobs: Job[] };

// Imports can span a chat tab remount. Keep them bound to one session and
// workspace lifetime and order selections even within the same React event.
const pending = new Map<string, Queue>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function notify() {
  for (const listener of listeners) listener();
}

function cancel(scope: string) {
  const queue = pending.get(scope);
  if (!queue) return;
  pending.delete(scope);
  queue.jobs.length = 0;
  queue.controller.abort();
  notify();
}

async function drain(scope: string, queue: Queue) {
  const { signal } = queue.controller;
  const { isValid } = queue.jobs[0];
  const unsubscribe = useAgentStore.subscribe((state) => {
    if (!signal.aborted && !isValid(state)) cancel(scope);
  });
  const cancelled = new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  try {
    // Let completed batches release their File objects while a later read is pending.
    while (queue.jobs.length && !signal.aborted) {
      const { read, onError } = queue.jobs.shift()!;
      const timer = setTimeout(() => {
        cancel(scope);
        onError();
      }, 30_000);
      try {
        // File.arrayBuffer() cannot be aborted. Release the queue immediately even
        // when a browser never resolves its read promise.
        await Promise.race([read(signal), cancelled]);
      } catch (error) {
        if (!signal.aborted) onError(error);
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    unsubscribe();
    if (pending.get(scope) === queue) {
      pending.delete(scope);
      notify();
    }
  }
}

export function scheduleImport(scope: string, job: Job) {
  const previous = pending.get(scope);
  if (previous) {
    previous.jobs.push(job);
    return;
  }
  const queue = { controller: new AbortController(), jobs: [job] };
  pending.set(scope, queue);
  notify();
  void drain(scope, queue);
}

export function attachmentScope(sessionId: string | null, state = useAgentStore.getState()): string {
  const origin = state._scratchOrigin;
  return JSON.stringify([origin ?? getActiveWorkspaceRevision(), origin == null ? state.workspacePath : '', sessionId]);
}

/** Workspace changes discard all imports. Session removal only discards that session's queue. */
export function hasPendingAttachmentReads(scope?: string): boolean {
  return scope === undefined ? pending.size > 0 : pending.has(scope);
}

export function useAttachmentQueue(scope: string) {
  const isReading = () => pending.has(scope);
  const busy = useSyncExternalStore(subscribe, isReading);
  return { busy, isReading, cancel: () => cancel(scope) };
}
