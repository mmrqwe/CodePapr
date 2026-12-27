/// <reference lib="webworker" />

import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import {
  buildWorkspaceProjectGraph,
  buildWorkspaceProjectMapSync,
} from '../tools/workspaceProjectGraphShared';
import type {
  ProjectGraphWorkerRequest,
  ProjectGraphWorkerMessage,
} from './projectGraphWorkerProtocol';

declare const self: DedicatedWorkerGlobalScope;

self.onmessage = (event: MessageEvent<ProjectGraphWorkerRequest>) => {
  const request = event.data;
  if (request.type !== 'build' && request.type !== 'from-map') return;

  try {
    if (request.type === 'build') {
      self.postMessage({ type: 'progress', phase: 'building-map' } as ProjectGraphWorkerMessage);
    }
    const params = request.type === 'build'
      ? { ...request.projectGraphParams, projectMap: buildWorkspaceProjectMapSync(request.projectMapParams) }
      : request.projectGraphParams;

    self.postMessage({ type: 'progress', phase: 'building-graph' } as ProjectGraphWorkerMessage);
    const projectGraph: WorkspaceProjectGraphResult = buildWorkspaceProjectGraph(params);

    self.postMessage({ type: 'result', projectGraph } as ProjectGraphWorkerMessage);
  } catch (error) {
    self.postMessage({ type: 'error', error: (error as Error).message || 'Unknown error' } as ProjectGraphWorkerMessage);
  }
};
