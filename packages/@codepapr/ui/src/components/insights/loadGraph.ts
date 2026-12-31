import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../../buildFlavor';
import type { WorkspaceListEntry, WorkspaceProjectGraphResult } from '../../tools/workspaceToolUtils';
import { DEFAULT_LSP_ENRICH_SYMBOLS, enrichWorkspaceProjectGraph } from '../../tools/workspaceToolUtils';
import { resolveProjectMapSymbolOverrides } from '../../tools/workspaceProjectMapLsp';
import { computeInsightCacheKey, type InsightCacheSettings } from '../../utils/projectGraphCacheKey';
import { waitForTask, yieldToMainThread } from '../../utils/taskScheduling';
import { readGraphSnapshot } from '../knowledgeGraph/model';
import { buildGraph, type Report } from '../../workers/buildGraph';
import { graphSourcesMatch } from '../../tools/workspaceGraphSources';
import { graphEntries, readGraphSources } from './graphInputs';

interface LoadRequest {
  workspacePath: string;
  initial: WorkspaceListEntry[];
  truncated: boolean;
  limits: InsightCacheSettings;
  refresh: boolean;
  signal: AbortSignal;
  report: Report;
  readError: string;
}

export async function loadGraph(request: LoadRequest): Promise<WorkspaceProjectGraphResult | null> {
  const { workspacePath, initial, limits, refresh, signal, report, readError } = request;
  signal.throwIfAborted();
  report('reading-files', 0);
  const listing = await graphEntries(workspacePath, initial, limits.insightMaxDepth, refresh, signal);
  signal.throwIfAborted();
  const { entries } = listing;
  const truncated = request.truncated || listing.truncated;
  const cacheKey = computeInsightCacheKey(workspacePath, entries, limits, truncated ? 'partial' : 'complete');
  if (!refresh) {
    try {
      const raw = await waitForTask(() =>
        invoke<string | null>('load_projectgraph_cache', { workspacePath }), signal, 8000);
      signal.throwIfAborted();
      const cached = readGraphSnapshot(raw, cacheKey);
      if (cached?.sourceKey && await graphSourcesMatch(workspacePath, entries, limits, signal, cached.sourceKey)) {
        return cached.graph;
      }
    } catch { /* Unreadable or incompatible caches can be rebuilt. */ }
  }
  signal.throwIfAborted();
  report('reading-files', 1);
  const inputs = await readGraphSources(workspacePath, entries, limits, signal);
  const { fileContents, lspContents, requested, read } = inputs;
  if (!requested) return null;
  if (!read) throw new Error(readError);

  report('resolving-symbols', 2);
  await yieldToMainThread();
  signal.throwIfAborted();
  const symbolOverrides = IS_LITE ? {} : await resolveProjectMapSymbolOverrides(
    workspacePath, lspContents, limits.insightMaxSymbols, 5, signal,
  ).catch(() => ({}));

  signal.throwIfAborted();
  report('building', 3);
  const params = { entries, fileContents, symbolOverrides };
  const graph = await buildGraph({
    type: 'build',
    projectMapParams: {
      ...params, rootRelativePath: '', maxTreeEntries: limits.insightMaxTreeEntries,
      maxStubsPerFile: limits.insightMaxSymbols,
      truncated: truncated || inputs.truncated,
    },
    projectGraphParams: { ...params, maxEdges: limits.insightMaxEdges },
  }, signal, report);

  signal.throwIfAborted();
  report('enriching', 5);
  const enriched = !IS_LITE && Object.keys(lspContents).length ? await enrichWorkspaceProjectGraph(
    graph, lspContents, 4, DEFAULT_LSP_ENRICH_SYMBOLS, workspacePath, signal, limits.insightMaxEdges,
  ).catch(() => graph) : graph;

  signal.throwIfAborted();
  // Do not turn a transient read failure into a persistent partial cache hit.
  if (inputs.cacheable && !enriched.degraded) {
    try {
      await waitForTask(() => invoke('save_projectgraph_cache', {
        workspacePath, cacheData: JSON.stringify({ cacheKey, sourceKey: inputs.sourceKey, projectGraph: enriched }),
      }), signal, 8000);
      if (!signal.aborted) window.dispatchEvent(new CustomEvent('codepapr:project-graph-ready', { detail: workspacePath }));
    } catch { /* The in-memory graph remains usable when saving fails. */ }
  }
  return enriched;
}
