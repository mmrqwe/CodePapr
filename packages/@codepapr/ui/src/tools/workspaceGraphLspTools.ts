import { invoke } from '@tauri-apps/api/core';
import {
  asString,
  asOptionalString,
  asOptionalNumber,
  asOptionalBoolean,
  asOptionalStringArray,
  asPositiveInteger,
  projectGraphToolResult,
  lookupWorkspaceSymbols,
  buildWorkspaceDependencySubgraph,
  findWorkspaceEntrypoints,
  analyzeWorkspaceChangeImpact,
  findWorkspaceSymbolImplementations,
  getWorkspaceSmartContext,
  asOptionalPositiveInteger,
  requestWorkspaceSymbolDefinition,
  requestWorkspaceSymbolReferences,
  requestWorkspaceHover,
  requestWorkspaceDocumentSymbol,
  requestWorkspaceSymbol,
  requestWorkspaceImplementation,
  requestWorkspacePrepareCallHierarchy,
  requestWorkspaceIncomingCalls,
  requestWorkspaceOutgoingCalls,
  performWorkspaceRename,
  performWorkspaceOrganizeImports,
  performWorkspaceApplyCodeAction,
  performWorkspaceFixDiagnostics,
  performWorkspaceFormatFiles,
} from '@codepapr/core';
import type { WorkspaceHost } from '@codepapr/core';
import { IS_LITE } from '../buildFlavor';
import * as ast from './workspaceAstNavigation';
import { toolByName } from './workspaceToolDefinitions';
import { isAbsolutePath } from '../store/permissionStore';
import { type WorkspaceToolContext } from './workspaceToolContext';

export function adoptAuthoritativeLspResult<T extends { available: boolean }>(
  lsp: T,
): (T & { source: 'lsp'; confidence: 'high' }) | null {
  if (!lsp.available) {
    return null;
  }
  return { ...lsp, source: 'lsp', confidence: 'high' };
}

export function registerWorkspaceGraphLspTools(ctx: WorkspaceToolContext): void {
  const {
    registry,
    workspace,
    getWorkspaceHost,
    resolveLanguageId,
    buildIntelligenceProjectGraph,
  } = ctx;

  registry.register(toolByName('workspace_project_graph'), async (args: Record<string, unknown>, context) => {
    const graph = await buildIntelligenceProjectGraph(args, context?.signal);
    return projectGraphToolResult(graph, {
      overview: (args.action ?? args.view) === 'overview',
      maxChars: ctx.options.graphOutputChars,
    });
  });

  // Query paths identify a file or filter inside the graph, not the
  // directory to list. Keep external paths on the existing approval route.
  function queryGraph(args: Record<string, unknown>, signal?: AbortSignal) {
    const path = asOptionalString(args.relativePath);
    const internal = path && !isAbsolutePath(path) && !path.split(/[\\/]/).includes('..');
    return buildIntelligenceProjectGraph(internal ? { ...args, relativePath: undefined } : args, signal);
  }

  registry.register(toolByName('workspace_symbol_lookup'), async (args: Record<string, unknown>, context) => {
    const graph = await queryGraph(args, context?.signal);
    return lookupWorkspaceSymbols(graph, {
      query: asOptionalString(args.query),
      relativePath: asOptionalString(args.relativePath),
      symbolKind: asOptionalString(args.symbolKind),
      language: asOptionalString(args.language),
      exported: asOptionalBoolean(args.exported, 'exported'),
      limit: asOptionalNumber(args.limit),
    });
  });

  registry.register(toolByName('workspace_dependency_subgraph'), async (args: Record<string, unknown>, context) => {
    const graph = await queryGraph(args, context?.signal);
    const direction = asOptionalString(args.direction);
    return buildWorkspaceDependencySubgraph(graph, {
      symbolId: asOptionalString(args.symbolId),
      relativePath: asOptionalString(args.relativePath),
      direction:
        direction === 'incoming' || direction === 'outgoing' || direction === 'both'
          ? direction
          : undefined,
      depth: asOptionalNumber(args.depth),
      maxNodes: asOptionalNumber(args.maxNodes),
      maxEdges: asOptionalNumber(args.maxEdges),
    });
  });

  registry.register(toolByName('workspace_entrypoints'), async (args: Record<string, unknown>, context) => {
    const graph = await buildIntelligenceProjectGraph(args, context?.signal);
    return findWorkspaceEntrypoints(graph, asOptionalNumber(args.limit));
  });

  registry.register(toolByName('workspace_change_impact'), async (args: Record<string, unknown>, context) => {
    const graph = await queryGraph(args, context?.signal);
    return analyzeWorkspaceChangeImpact(graph, {
      symbolId: asOptionalString(args.symbolId),
      relativePath: asOptionalString(args.relativePath),
      depth: asOptionalNumber(args.depth),
      maxNodes: asOptionalNumber(args.maxNodes),
      maxEdges: asOptionalNumber(args.maxEdges),
    });
  });

  registry.register(toolByName('workspace_symbol_implementations'), async (args: Record<string, unknown>, context) => {
    const graph = await queryGraph(args, context?.signal);
    return findWorkspaceSymbolImplementations(graph, {
      symbolId: asOptionalString(args.symbolId),
      relativePath: asOptionalString(args.relativePath),
      symbolName: asOptionalString(args.symbolName),
      limit: asOptionalNumber(args.limit),
    });
  });

  registry.register(toolByName('workspace_smart_context'), async (args: Record<string, unknown>, context) => {
    const graph = await queryGraph(args, context?.signal);
    return getWorkspaceSmartContext(graph, {
      query: asString(args.query, 'query'),
      relativePath: asOptionalString(args.relativePath),
      depth: asOptionalNumber(args.depth),
    });
  });

  if (IS_LITE) return;

  // Empty answers from a working server are authoritative. Consult the
  // workspace graph only if this LSP operation is unavailable.
  function navigation<T extends { available: boolean }>(
    name: string,
    request: (host: WorkspaceHost, input: ast.NavigationInput) => Promise<T>,
    fallback: (request: ast.AstRequest) => Promise<T>,
  ) {
    registry.register(toolByName(name), async (args: Record<string, unknown>, context) => {
      const signal = context?.signal;
      signal?.throwIfAborted();
      const relativePath = asString(args.relativePath, 'relativePath');
      const wholeFile = name === 'workspace_workspace_symbol' || name === 'workspace_document_symbol';
      const input: ast.NavigationInput = {
        relativePath,
        languageId: resolveLanguageId(relativePath),
        line: asPositiveInteger(wholeFile ? args.line ?? 1 : args.line, 'line'),
        column: asOptionalPositiveInteger(args.column, 'column'),
      };
      if (name === 'workspace_symbol_references') {
        input.includeDeclaration = asOptionalBoolean(args.includeDeclaration, 'includeDeclaration');
      }
      if (name === 'workspace_workspace_symbol') input.query = asOptionalString(args.query);
      const host = getWorkspaceHost(signal);
      const lsp = await request(host, input);
      signal?.throwIfAborted();
      return adoptAuthoritativeLspResult(lsp) ?? fallback({
        host, input, signal, graph: () => queryGraph(args, signal),
      });
    });
  }

  navigation('workspace_symbol_definition', requestWorkspaceSymbolDefinition, ast.definition);
  navigation('workspace_symbol_references', requestWorkspaceSymbolReferences, ast.references);
  navigation('workspace_symbol_hover', requestWorkspaceHover, ast.hover);
  navigation('workspace_document_symbol', requestWorkspaceDocumentSymbol, ast.documentSymbols);
  navigation('workspace_workspace_symbol', requestWorkspaceSymbol, ast.workspaceSymbols);
  navigation('workspace_implementation', requestWorkspaceImplementation, ast.implementation);
  navigation('workspace_prepare_call_hierarchy', requestWorkspacePrepareCallHierarchy, ast.prepare);
  navigation('workspace_incoming_calls', requestWorkspaceIncomingCalls, ast.calls('incoming'));
  navigation('workspace_outgoing_calls', requestWorkspaceOutgoingCalls, ast.calls('outgoing'));

  registry.register(toolByName('workspace_rename_symbol'), async (args: Record<string, unknown>, context) => {
    const relativePath = asString(args.relativePath, 'relativePath');
    return await performWorkspaceRename(getWorkspaceHost(context?.signal), {
      relativePath,
      languageId: resolveLanguageId(relativePath),
      line: asPositiveInteger(args.line, 'line'),
      column: asOptionalNumber(args.column),
      newName: asString(args.newName, 'newName'),
    });
  });

  registry.register(toolByName('workspace_organize_imports'), async (args: Record<string, unknown>, context) => {
    const relativePath = asString(args.relativePath, 'relativePath');
    return await performWorkspaceOrganizeImports(getWorkspaceHost(context?.signal), {
      relativePath,
      languageId: resolveLanguageId(relativePath),
      line: asPositiveInteger(args.line ?? 1, 'line'),
      column: asOptionalNumber(args.column) ?? 1,
    });
  });

  registry.register(toolByName('workspace_apply_code_action'), async (args: Record<string, unknown>, context) => {
    const relativePath = asString(args.relativePath, 'relativePath');
    return await performWorkspaceApplyCodeAction(getWorkspaceHost(context?.signal), {
      relativePath,
      languageId: resolveLanguageId(relativePath),
      line: asPositiveInteger(args.line, 'line'),
      column: asOptionalNumber(args.column),
      title: asOptionalString(args.title),
      kind: asOptionalString(args.kind),
      preferredOnly: asOptionalBoolean(args.preferredOnly, 'preferredOnly'),
    });
  });

  registry.register(toolByName('workspace_fix_diagnostics'), async (args: Record<string, unknown>, context) => {
    const relativePath = asString(args.relativePath, 'relativePath');
    return await performWorkspaceFixDiagnostics(getWorkspaceHost(context?.signal), {
      relativePath,
      languageId: resolveLanguageId(relativePath),
      line: asPositiveInteger(args.line ?? 1, 'line'),
      column: asOptionalNumber(args.column) ?? 1,
    });
  });

  registry.register(toolByName('workspace_lsp_diagnostics'), async (args: Record<string, unknown>, context) => {
    const relativePath = asOptionalString(args.relativePath);
    const workspacePath = workspace();
    const signal = context?.signal;
    signal?.throwIfAborted();
    if (!relativePath) {
      // Only active editor documents. Listing providers would start unrelated languages.
      return JSON.stringify(await invoke('lsp_workspace_diagnostics', { workspacePath }));
    }
    const languageId = resolveLanguageId(relativePath);
    const { content } = await getWorkspaceHost(signal).readTextFile({ relativePath, maxBytes: 1_000_000 });
    signal?.throwIfAborted();
    return JSON.stringify(await invoke('lsp_workspace_diagnostics', {
      workspacePath,
      document: { path: relativePath, languageId, content },
    }));
  });

  registry.register(toolByName('workspace_format_files'), async (args: Record<string, unknown>, context) => {
    const relativePaths = asOptionalStringArray(args.relativePaths);
    if (!relativePaths || relativePaths.length === 0) {
      throw new Error('relativePaths 必须是非空字符串数组');
    }
    return await performWorkspaceFormatFiles(
      getWorkspaceHost(context?.signal),
      relativePaths.map((relativePath) => ({
        relativePath,
        languageId: resolveLanguageId(relativePath),
      })),
      {
        tabSize: asOptionalNumber(args.tabSize),
        insertSpaces: asOptionalBoolean(args.insertSpaces, 'insertSpaces'),
      }
    );
  });

}
