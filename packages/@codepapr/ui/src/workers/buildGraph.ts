import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import {
  buildWorkspaceProjectGraph, buildWorkspaceProjectMapSync,
  type BuildWorkspaceProjectGraphParams,
} from '../tools/workspaceProjectGraphShared';
import { yieldToMainThread } from '../utils/taskScheduling';
import type { ProjectGraphWorkerRequest, ProjectGraphWorkerMessage } from './projectGraphWorkerProtocol';

export interface GraphProgress {
  phase: 'reading-files' | 'resolving-symbols' | 'building' | 'enriching';
  current: number;
  total: number;
}

export type Report = (phase: GraphProgress['phase'], current: number) => void;

const BUILD_TIMEOUT_MS = 60_000;

async function runWorker(worker: Worker, request: ProjectGraphWorkerRequest, signal: AbortSignal, report?: Report) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<WorkspaceProjectGraphResult | null>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('ProjectGraph worker timeout')), BUILD_TIMEOUT_MS);
      worker.onmessage = (event: MessageEvent<ProjectGraphWorkerMessage>) => {
        if (signal.aborted) return;
        const msg = event.data;
        if (msg.type === 'progress') report?.('building', msg.phase === 'building-map' ? 3 : 4);
        if (msg.type === 'result') resolve(msg.projectGraph);
        if (msg.type === 'error') reject(new Error(msg.error));
      };
      worker.onerror = (event) => {
        event.preventDefault();
        resolve(null);
      };
      worker.onmessageerror = () => reject(new Error('Invalid ProjectGraph worker response'));
      worker.postMessage(request);
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}

// Starting a worker and cloning the map can cost more than a small query.
// Offload tool builds likely to exceed a frame budget on the UI thread.
function largeToolGraph({ projectMap, fileContents }: BuildWorkspaceProjectGraphParams) {
  const sources = Object.values(fileContents);
  return sources.length >= 400
    || projectMap.files.reduce((sum, f) => sum + f.symbols.length, 0) >= 3_000
    || sources.reduce((sum, f) => sum + f.bytes, 0) >= 1_000_000;
}

export async function buildGraph(request: ProjectGraphWorkerRequest, signal: AbortSignal, report?: Report) {
  signal.throwIfAborted();
  let worker: Worker | undefined;
  if (typeof Worker !== 'undefined' && (request.type === 'build' || largeToolGraph(request.projectGraphParams))) {
    try {
      worker = new Worker(new URL('./projectGraphWorker.ts', import.meta.url), { type: 'module' });
    } catch { /* Hosts without module workers use the same builder locally. */ }
  }
  if (worker) {
    const result = await runWorker(worker, request, signal, report);
    if (result) return result;
  }
  // A worker which timed out or reported a build failure must never rerun
  // the same unbounded task synchronously on the interface thread.
  signal.throwIfAborted();
  if (request.type === 'from-map') return buildWorkspaceProjectGraph(request.projectGraphParams);
  const projectMap = buildWorkspaceProjectMapSync(request.projectMapParams);
  await yieldToMainThread();
  signal.throwIfAborted();
  report?.('building', 4);
  return buildWorkspaceProjectGraph({ ...request.projectGraphParams, projectMap });
}
