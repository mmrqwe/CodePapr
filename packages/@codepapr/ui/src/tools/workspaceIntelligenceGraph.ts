import { asOptionalNumber, asOptionalString, boundedNumber } from '@codepapr/core';
import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../buildFlavor';
import { buildGraph } from '../workers/buildGraph';
import { readGraphSources } from './workspaceGraphSources';
import { resolveProjectMapSymbolOverrides } from './workspaceProjectMapLsp';
import type { ListFilesResult, ProjectGraphArgs } from './workspaceToolHelpers';
import {
  buildWorkspaceProjectMap,
  enrichWorkspaceProjectGraph,
  filterWorkspaceInsightEntries,
  PROJECT_MAP_FILE_BYTE_LIMIT,
  type WorkspaceProjectGraphResult as Graph,
} from './workspaceToolUtils';

const TTL_MS = 60_000;
const MAX_ENTRIES = 3;
interface Build {
  controller: AbortController;
  pending: Promise<Graph>;
  readers: number;
}

function graphOptions(args: Record<string, unknown>) {
  const limit = (value: unknown, fallback = Number.MAX_SAFE_INTEGER, min = 1) =>
    boundedNumber(asOptionalNumber(value), fallback, min, Number.MAX_SAFE_INTEGER);
  return {
    relativePath: asOptionalString(args.relativePath),
    maxDepth: limit(args.maxDepth, 16),
    maxFiles: limit(args.maxFiles),
    maxTreeEntries: limit(args.maxTreeEntries, 320, 20),
    maxSymbolsPerFile: limit(args.maxSymbolsPerFile),
    maxEdges: limit(args.maxEdges),
    maxBytes: limit(args.maxBytes, PROJECT_MAP_FILE_BYTE_LIMIT, 10_000),
  } satisfies ProjectGraphArgs;
}

// Readers can cancel independently. Stop shared work only after the last
// reader leaves, or when a workspace edit invalidates the entire build.
function subscribe(build: Build, signal?: AbortSignal): Promise<Graph> {
  const shared = build.controller.signal;
  build.readers++;
  return new Promise<Graph>((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal?.reason ?? shared.reason);
      if (!build.readers) build.controller.abort();
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', abort);
      shared.removeEventListener('abort', abort);
      build.readers--;
    };
    signal?.addEventListener('abort', abort, { once: true });
    shared.addEventListener('abort', abort, { once: true });
    build.pending.then(resolve, reject).finally(() => {
      if (!signal?.aborted && !shared.aborted) cleanup();
    });
  });
}

export function createIntelligenceGraph(
  workspace: () => string,
  ensureAllowed: (path: string | undefined, operation: 'list', signal: AbortSignal) => Promise<void>,
  includeCodepaprApps: boolean,
) {
  const cache = new Map<string, { graph: Graph; createdAt: number }>();
  const inflight = new Map<string, Build>();

  const invalidateProjectGraphCache = () => {
    cache.clear();
    const stale = Array.from(inflight.values());
    inflight.clear();
    for (const build of stale) build.controller.abort();
  };

  const compute = async (parsed: ReturnType<typeof graphOptions>, signal: AbortSignal) => {
    const workspacePath = workspace();
    await ensureAllowed(parsed.relativePath, 'list', signal);
    signal.throwIfAborted();
    const listed = await invoke<ListFilesResult>('list_workspace_files', {
      workspacePath, relativePath: parsed.relativePath, maxDepth: parsed.maxDepth, includeCodepaprApps,
    });
    signal.throwIfAborted();
    const entries = filterWorkspaceInsightEntries(listed.entries);
    const { fileContents, lspContents, truncated, cacheable } = await readGraphSources(workspacePath, entries, {
      insightMaxFileBytes: parsed.maxBytes, insightMaxSourceFiles: parsed.maxFiles,
    }, signal);
    signal.throwIfAborted();
    const symbolOverrides = IS_LITE ? {} : await resolveProjectMapSymbolOverrides(
      workspacePath, lspContents, parsed.maxSymbolsPerFile, 5, signal,
    );
    signal.throwIfAborted();
    const params = {
      rootRelativePath: listed.root || parsed.relativePath, entries, fileContents, symbolOverrides,
      maxTreeEntries: parsed.maxTreeEntries, maxStubsPerFile: parsed.maxSymbolsPerFile,
      truncated: listed.truncated || truncated,
    };
    let complete = cacheable;
    const projectMap = await buildWorkspaceProjectMap(params, signal).catch((error) => {
      signal.throwIfAborted();
      complete = false;
      console.warn('buildWorkspaceProjectMap failed, falling back to tree-only map:', error);
      return buildWorkspaceProjectMap({ ...params, fileContents: {}, symbolOverrides: {}, truncated: true }, signal);
    });
    signal.throwIfAborted();
    const graph = await buildGraph({
      type: 'from-map',
      projectGraphParams: { projectMap, entries, fileContents, symbolOverrides, maxEdges: parsed.maxEdges },
    }, signal);
    signal.throwIfAborted();
    const enriched = IS_LITE ? graph : await enrichWorkspaceProjectGraph(
      graph, lspContents, 4, undefined, workspacePath, signal, parsed.maxEdges,
    ).catch(() => graph);
    return { graph: enriched, complete: complete && !enriched.degraded };
  };

  const buildIntelligenceProjectGraph = async (args: Record<string, unknown>, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const parsed = graphOptions(args);
    const key = JSON.stringify(parsed);
    const cached = cache.get(key);
    if (cached && Date.now() - cached.createdAt < TTL_MS) return cached.graph;
    cache.delete(key);
    const active = inflight.get(key);
    if (active && !active.controller.signal.aborted) return subscribe(active, signal);

    const controller = new AbortController();
    const forget = () => {
      if (inflight.get(key)?.controller === controller) inflight.delete(key);
    };
    controller.signal.addEventListener('abort', forget, { once: true });
    const pending = compute(parsed, controller.signal).then(({ graph, complete }) => {
      controller.signal.throwIfAborted();
      if (complete && inflight.get(key)?.controller === controller) {
        const oldest = cache.keys().next().value;
        if (cache.size >= MAX_ENTRIES && oldest !== undefined) cache.delete(oldest);
        cache.set(key, { graph, createdAt: Date.now() });
      }
      return graph;
    }).finally(forget);
    const build = { pending, controller, readers: 0 };
    inflight.set(key, build);
    return subscribe(build, signal);
  };

  return { buildIntelligenceProjectGraph, invalidateProjectGraphCache };
}
