import { useEffect, useMemo, useState } from 'react';
import { runForegroundCommand } from '../tools/runForegroundCommand';
import { errorMessage } from '@codepapr/common';
import { getWorkspaceSelectionRevision, useAgentStore } from '../store/agentStore';
import type { PathSearchResult, SearchMatch, SearchResult } from '../tools/workspaceToolHelpers';

export const MAX_RESULTS = 50;
export type FileMode = 'content' | 'filename';
export type FileResult = Pick<SearchMatch, 'line' | 'path' | 'column' | 'preview'>;
interface Request {
  query: string;
  workspacePath: string;
  revision: number;
  mutation: number;
  mode: FileMode;
}
interface Response {
  request: Request;
  results: FileResult[];
  truncated?: boolean;
  skippedFiles?: number;
  error?: string;
}

async function search(request: Request, signal: AbortSignal): Promise<Response> {
  const { query, workspacePath, mode } = request;
  const params = { workspacePath, query, caseSensitive: false, isRegexp: false };
  if (mode === 'filename') {
    // 新宿主在限额前筛选文件和排序。旧宿主会返回目录，保留额外候选和客户端过滤。
    const raw = await runForegroundCommand<PathSearchResult>('search_workspace_paths', {
      ...params, filesOnly: true, maxResults: MAX_RESULTS * 2,
    }, signal);
    const files = raw.matches.filter(match => !match.isDir);
    return {
      request,
      results: files.slice(0, MAX_RESULTS).map(match => ({ path: match.path, line: 1, preview: match.name })),
      truncated: raw.truncated || files.length > MAX_RESULTS,
    };
  }
  const raw = await runForegroundCommand<SearchResult>('search_workspace_text', {
    ...params, contextLines: 0, maxResults: MAX_RESULTS, maxMatchesPerFile: 3,
  }, signal);
  return { request, results: raw.matches, truncated: raw.truncated, skippedFiles: raw.skippedFiles };
}

export function useWorkspaceSearch(query: string, mode: FileMode) {
  const workspacePath = useAgentStore(state => state.workspacePath);
  const revision = useAgentStore(getWorkspaceSelectionRevision);
  const mutation = useAgentStore(state => query ? state.workspaceMutationVersion : 0);
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<Response>();
  const request = useMemo(() => query && workspacePath
    ? { query, workspacePath, revision, mutation, mode, attempt } : null,
  [query, workspacePath, revision, mutation, mode, attempt]);

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const next = await search(request, controller.signal);
        if (!controller.signal.aborted) setResponse(next);
      } catch (error) {
        if (!controller.signal.aborted) setResponse({ request, results: [], error: errorMessage(error) || 'IPC' });
      }
    }, 300);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request]);

  const current = response?.request === request ? response : undefined;
  const canNavigate = () => request && request.workspacePath === useAgentStore.getState().workspacePath
    && request.revision === getWorkspaceSelectionRevision()
    && request.mutation === useAgentStore.getState().workspaceMutationVersion;
  return { workspacePath, current, canNavigate, retry: () => setAttempt(value => value + 1) };
}
