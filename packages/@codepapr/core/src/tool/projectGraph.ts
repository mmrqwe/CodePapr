export { projectGraphToolResult, stripGraphNoise } from './workspace/graph/graphOutput';
export type * from './workspace/graph/graphTypes';
export { extractStructuralSymbols } from './workspace/graph/structuralSymbols';
export { enrichProjectGraphEdges } from './workspace/graph/lspEdges';

import type { ProjectGraphFileInput, ProjectGraphFileContent, ProjectGraphNode, ProjectGraphEdge, WorkspaceProjectGraphResult, BuildWorkspaceProjectGraphParams } from './workspace/graph/graphTypes';
import type { FileModuleContext, ProjectGraphSymbolCandidate } from './workspace/graph/moduleContext';
import { normalizeGraphPath as normalizePath, normalizeIdentifierKey } from './workspace/graph/graphUtils';
import { fileNodeId, symbolNodeId, qualifiedSymbolName } from './workspace/graph/graphNodeId';
import { detectLanguage } from './workspace/graph/graphLanguage';
import { maskNonCode } from './workspace/graph/codeMask';
import { createJavaImportResolver } from './workspace/graph/javaImports';
import { createGoImportResolver } from './workspace/graph/goImports';
import { classifyFileType } from './workspace/graph/fileTypes';
import { createFileImports } from './workspace/graph/fileImports';
import { basename } from './workspace/graph/importPaths';
import { createPythonImportResolver } from './workspace/graph/pythonImports';
import { buildModuleContext } from './workspace/graph/buildModuleContext';
import { SymbolResolver } from './workspace/graph/symbolResolver';
import { extractSymbolRelations, relationKind, resolveRelatedSymbol } from './workspace/graph/symbolRelations';
import { fileHasEntrypointBootstrapEvidence, symbolLooksLikeNamedEntrypoint, symbolEntryPointScore, fileEntryPointScore } from './workspace/graph/entrypoints';
import { validateProjectGraph, computeQualityMetrics } from './workspace/graph/graphValidation';
import { buildCallEdges } from './workspace/graph/callEdges';

export function buildWorkspaceProjectGraph(params: BuildWorkspaceProjectGraphParams): WorkspaceProjectGraphResult {
  try {
    return buildWorkspaceProjectGraphImpl(params);
  } catch (e) {
    const reason = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    console.warn('[ProjectGraph] build failed, returning degraded tree-only result:', reason);
    // 降级：仅保留目录树骨架，剥离语义/符号/边，避免 Explore 子代理整体崩
    return buildDegradedProjectGraph(params, reason);
  }
}

function buildDegradedProjectGraph(
  params: BuildWorkspaceProjectGraphParams,
  reason: string,
): WorkspaceProjectGraphResult {
  const truncated = Boolean(params.truncated);
  const fileNodes: ProjectGraphNode[] = (params.files ?? []).map((file) => ({
    id: fileNodeId(normalizePath(file.path)),
    kind: 'file' as const,
    label: basename(normalizePath(file.path)) || file.path,
    path: normalizePath(file.path),
    fileType: classifyFileType(normalizePath(file.path)),
    ...(file.language ? { language: file.language } : {}),
    ...(typeof file.bytes === 'number' ? { bytes: file.bytes } : {}),
    ...(file.entryPoint ? { entryPoint: true } : {}),
  }));

  return {
    root: params.root,
    tree: params.tree,
    files: params.files ?? [],
    nodes: fileNodes,
    edges: [],
    summary: {
      files: fileNodes.length,
      testFiles: 0,
      configFiles: 0,
      docFiles: 0,
      symbols: 0,
      imports: 0,
      reexports: 0,
      extends: 0,
      implements: 0,
      calls: 0,
      testedBy: 0,
      configures: 0,
      lspSymbols: 0,
      entryPoints: 0,
      orphanNodes: 0,
      edges: 0,
      truncated,
      lspEnhanced: false,
      validated: false,
    },
    quality: {
      lspCoverage: 0,
      astCoverage: 0,
      callGraphPrecision: 0,
      importResolutionRate: 0,
    },
    truncated,
    degraded: true,
    degradedReason: reason,
  };
}

function buildWorkspaceProjectGraphImpl(params: BuildWorkspaceProjectGraphParams): WorkspaceProjectGraphResult {
  const maxEdges = Math.max(1, params.maxEdges ?? Number.MAX_SAFE_INTEGER);
  const nodes: ProjectGraphNode[] = [];
  const edges: ProjectGraphEdge[] = [];
  const seenNodes = new Set<string>();
  const seenEdges = new Set<string>();
  const allFileSet = new Set<string>();
  const fileLookup = new Map<string, ProjectGraphFileInput>();
  const candidatesByPath = new Map<string, ProjectGraphSymbolCandidate[]>();
  const candidatesBySimpleName = new Map<string, ProjectGraphSymbolCandidate[]>();
  const candidatesByQualifiedName = new Map<string, ProjectGraphSymbolCandidate[]>();
  const moduleContexts = new Map<string, FileModuleContext>();
  let lspSymbols = 0;
  let semanticEdgeCount = 0;

  const addContainsEdge = (edge: ProjectGraphEdge): boolean => {
    if (seenEdges.has(edge.id)) return false;
    seenEdges.add(edge.id);
    edges.push(edge);
    return true;
  };

  const addSemanticEdge = (edge: ProjectGraphEdge): boolean => {
    if (semanticEdgeCount >= maxEdges || seenEdges.has(edge.id)) return false;
    seenEdges.add(edge.id);
    edges.push(edge);
    semanticEdgeCount++;
    return true;
  };

  for (const entry of params.allFiles ?? []) {
    if (!entry.isDir) {
      allFileSet.add(normalizePath(entry.path));
    }
  }
  const fileContents = new Map<string, ProjectGraphFileContent>();
  for (const [path, file] of Object.entries(params.fileContents ?? {})) {
    const normalized = normalizePath(path);
    allFileSet.add(normalized);
    fileContents.set(normalized, file);
  }
  for (const file of params.files) {
    const normalizedPath = normalizePath(file.path);
    allFileSet.add(normalizedPath);
  }

  const prioritizedFiles = [...params.files]
    .map((file) => {
      const normalizedPath = normalizePath(file.path);
      const contentForScore = fileContents.get(normalizedPath)?.content;
      const score = fileEntryPointScore(file, contentForScore);
      return {
        ...file,
        path: normalizedPath,
        entryPoint: fileHasEntrypointBootstrapEvidence(file, contentForScore) && score >= 60,
        entryPointScore: score,
      } satisfies ProjectGraphFileInput;
    })
    .sort((left, right) => {
      const scoreDiff = (right.entryPointScore ?? 0) - (left.entryPointScore ?? 0);
      return scoreDiff !== 0 ? scoreDiff : left.path.localeCompare(right.path);
    });

  const ensureFileNode = (file: ProjectGraphFileInput): string => {
    const normalizedPath = normalizePath(file.path);
    const id = fileNodeId(normalizedPath);
    if (!seenNodes.has(id)) {
      seenNodes.add(id);
      nodes.push({
        id,
        kind: 'file',
        label: basename(normalizedPath) || normalizedPath,
        path: normalizedPath,
        fileType: classifyFileType(normalizedPath),
        ...(file.language ? { language: file.language } : {}),
        ...(typeof file.bytes === 'number' ? { bytes: file.bytes } : {}),
        ...(file.entryPoint ? { entryPoint: true } : {}),
        ...(typeof file.entryPointScore === 'number' ? { entryPointScore: file.entryPointScore } : {}),
      });
    }
    return id;
  };

  for (const file of prioritizedFiles) {
    fileLookup.set(file.path, file);
    const fileId = ensureFileNode(file);
    const pathCandidates: ProjectGraphSymbolCandidate[] = [];

    file.symbols.forEach((symbol, index) => {
      const id = symbolNodeId(file.path, symbol, index);
      const qualifiedName = qualifiedSymbolName(symbol);
      const localEntryPointScore = symbolEntryPointScore(symbol) + (file.entryPoint ? 10 : 0);
      if (!seenNodes.has(id)) {
        seenNodes.add(id);
        nodes.push({
          id,
          kind: 'symbol',
          label: qualifiedName,
          path: file.path,
          language: file.language,
          symbol,
          symbolSource: file.symbolSource,
          qualifiedName,
          ...(symbolLooksLikeNamedEntrypoint(symbol) && localEntryPointScore >= 35
            ? { entryPoint: true, entryPointScore: localEntryPointScore }
            : {}),
        });
        if (file.symbolSource === 'lsp') {
          lspSymbols += 1;
        }
      }

      const candidate = {
        id,
        path: file.path,
        symbol,
        qualifiedName,
      } satisfies ProjectGraphSymbolCandidate;
      pathCandidates.push(candidate);

      const simpleKey = normalizeIdentifierKey(symbol.name);
      if (simpleKey) {
        const existing = candidatesBySimpleName.get(simpleKey) ?? [];
        existing.push(candidate);
        candidatesBySimpleName.set(simpleKey, existing);
      }

      const qualifiedKey = normalizeIdentifierKey(qualifiedName);
      if (qualifiedKey) {
        const existing = candidatesByQualifiedName.get(qualifiedKey) ?? [];
        existing.push(candidate);
        candidatesByQualifiedName.set(qualifiedKey, existing);
      }

      addContainsEdge({
        id: `contains:${fileId}->${id}`,
        kind: 'contains',
        from: fileId,
        to: id,
        label: 'contains',
      });
    });

    candidatesByPath.set(file.path, pathCandidates);
  }

  const resolvers = {
    files: createFileImports(allFileSet),
    python: createPythonImportResolver(allFileSet),
    java: createJavaImportResolver(allFileSet, fileContents, candidatesByPath),
    go: createGoImportResolver(allFileSet, fileContents, candidatesByPath),
  };
  for (const file of prioritizedFiles) {
    const fileContent = fileContents.get(file.path)?.content;
    if (!fileContent) {
      continue;
    }
    if (file.path.endsWith('.go')) file.packageName = resolvers.go.packageName(file.path);
    moduleContexts.set(file.path, buildModuleContext(file.path, fileContent, allFileSet, resolvers, file.language));
  }

  const resolver = new SymbolResolver(candidatesByPath, moduleContexts);
  for (const file of prioritizedFiles) {
    if (semanticEdgeCount >= maxEdges) {
      break;
    }

    const fileId = ensureFileNode(file);
    const moduleContext = moduleContexts.get(file.path);
    for (const reference of moduleContext?.references ?? []) {
      if (semanticEdgeCount >= maxEdges) break;
      const paths = typeof reference.targetPath === 'string' ? [reference.targetPath] : reference.targetPath;
      for (const targetPath of paths) {
        if (semanticEdgeCount >= maxEdges) break;
        const targetFile =
          fileLookup.get(targetPath) ?? {
            path: targetPath,
            language: '',
            bytes: fileContents.get(targetPath)?.bytes ?? 0,
            symbols: [],
          };

        const targetId = ensureFileNode(targetFile);
        addSemanticEdge({
          id: `${reference.kind}:${fileId}->${targetId}:${reference.specifier}`,
          kind: reference.kind,
          from: fileId,
          to: targetId,
          label: reference.specifier,
        });
      }
    }

    // 具名导入若能解析到具体符号（而非只是文件），额外补一条文件->符号的 imports 边。
    // 否则 class/interface 等仅被 import + new/类型引用（没有 calls/extends/implements）
    // 的符号在图里永远拿不到任何入边，会被 dead_code 误判为死代码。
    for (const bindings of moduleContext?.importedSymbols?.values() ?? []) {
      if (semanticEdgeCount >= maxEdges) {
        break;
      }
      for (const binding of bindings) {
        if (binding.wildcard) continue;
        const resolved = resolver.exported(binding.targetPath, binding.importedName ?? '');
        if (!resolved) {
          continue;
        }

        addSemanticEdge({
          id: `imports:${fileId}->${resolved.id}:${binding.importedName ?? resolved.symbol.name}`,
          kind: 'imports',
          from: fileId,
          to: resolved.id,
          label: binding.importedName,
        });
      }
    }

    const language = detectLanguage(file.path, file.language);
    for (const candidate of candidatesByPath.get(file.path) ?? []) {
      if (semanticEdgeCount >= maxEdges) {
        break;
      }

      const relations = extractSymbolRelations(candidate.symbol, language);
      for (const relation of relations) {
        const targetCandidate = resolveRelatedSymbol({
          sourcePath: file.path,
          relation: relation.target,
          moduleContext,
          resolver,
          candidatesByPath,
          candidatesBySimpleName,
          candidatesByQualifiedName,
        });
        if (!targetCandidate || targetCandidate.id === candidate.id) {
          continue;
        }

        const kind = relationKind(language, candidate.symbol.kind, targetCandidate.symbol.kind, relation.kind);
        if (kind === 'extends') resolver.registerBase(candidate, targetCandidate);
        addSemanticEdge({
          id: `${kind}:${candidate.id}->${targetCandidate.id}:${relation.target.qualifiedName ?? relation.target.simpleName}`,
          kind,
          from: candidate.id,
          to: targetCandidate.id,
          label: relation.target.raw,
        });
      }
    }
  }

  // ============= Phase 2.4: C# Cross-File Type References =============
  // C# `using` imports namespaces (usually framework), not local files.
  // Detect cross-file type references by scanning for type names defined in other files.
  const CSHARP_TYPE_KINDS = new Set(['class', 'interface', 'struct', 'enum', 'record']);
  for (const file of prioritizedFiles) {
    if (semanticEdgeCount >= maxEdges) break;
    const lang = detectLanguage(file.path, file.language);
    if (lang !== 'csharp') continue;

    const fileContent = fileContents.get(file.path)?.content;
    if (!fileContent) continue;

    const fileId = ensureFileNode(file);
    const seenTypeRefs = new Set<string>();

    const code = maskNonCode(fileContent, 'csharp');
    const typeRefPattern = /\bnew\s+([A-Z]\w*)\s*\(|\b([A-Z]\w*)\s*\.\s*\w+/g;
    let typeMatch: RegExpExecArray | null;
    while ((typeMatch = typeRefPattern.exec(code)) !== null) {
      const typeName = typeMatch[1] ?? typeMatch[2];
      if (!typeName || seenTypeRefs.has(typeName)) continue;
      seenTypeRefs.add(typeName);

      const typeKey = normalizeIdentifierKey(typeName);
      if (!typeKey) continue;
      const candidates = (candidatesBySimpleName.get(typeKey) ?? [])
        .filter((c) => CSHARP_TYPE_KINDS.has(c.symbol.kind) && c.symbol.name === typeName &&
          detectLanguage(c.path, fileLookup.get(c.path)?.language) === 'csharp');
      if (candidates.length !== 1) continue;

      for (const candidate of candidates) {
        if (candidate.path === file.path) continue;
        const targetFile = fileLookup.get(candidate.path);
        if (!targetFile) continue;

        const targetId = ensureFileNode(targetFile);
        const edgeId = `imports:${fileId}->${targetId}:${typeName}`;
        addSemanticEdge({
          id: edgeId,
          kind: 'imports',
          from: fileId,
          to: targetId,
          label: typeName,
        });
      }
    }
  }

  // ============= Phase 2.4b: tested_by / configures 边 =============
  const sourceNodeIds = new Set<string>();
  const testNodeIds = new Set<string>();
  const configNodeIds = new Set<string>();
  for (const node of nodes) {
    if (node.kind !== 'file') continue;
    if (node.fileType === 'source') sourceNodeIds.add(node.id);
    if (node.fileType === 'test') testNodeIds.add(node.id);
    if (node.fileType === 'config') configNodeIds.add(node.id);
  }

  if (testNodeIds.size > 0) {
    for (const edge of edges) {
      if (edge.kind !== 'imports' && edge.kind !== 'reexports') continue;
      if (testNodeIds.has(edge.from) && sourceNodeIds.has(edge.to)) {
        const testedById = `tested_by:${edge.from}->${edge.to}`;
        if (seenEdges.has(testedById)) continue;
        seenEdges.add(testedById);
        edges.push({
          id: testedById,
          kind: 'tested_by',
          from: edge.from,
          to: edge.to,
          label: 'tested_by',
        });
      }
    }
  }

  if (configNodeIds.size > 0) {
    for (const edge of edges) {
      if (edge.kind !== 'imports' && edge.kind !== 'reexports') continue;
      if (configNodeIds.has(edge.to)) {
        const configuresId = `configures:${edge.from}->${edge.to}`;
        if (seenEdges.has(configuresId)) continue;
        seenEdges.add(configuresId);
        edges.push({
          id: configuresId,
          kind: 'configures',
          from: edge.from,
          to: edge.to,
          label: 'configures',
        });
      }
    }
  }

  const duplicateCounts = new Map<string, number>();
  for (const node of nodes) {
    if (node.kind !== 'symbol') {
      continue;
    }

    const key = normalizeIdentifierKey(node.qualifiedName ?? node.label) ?? node.label;
    duplicateCounts.set(key, (duplicateCounts.get(key) ?? 0) + 1);
  }

  for (const node of nodes) {
    if (node.kind !== 'symbol') {
      continue;
    }

    const key = normalizeIdentifierKey(node.qualifiedName ?? node.label) ?? node.label;
    if ((duplicateCounts.get(key) ?? 0) > 1) {
      node.label = `${node.qualifiedName ?? node.label} · ${node.path}:L${node.symbol?.line ?? 0}`;
      node.disambiguated = true;
    }
  }

  // ============= Phase 2.5: Call Graph =============
  const callEdgeCounter = { value: semanticEdgeCount };
  buildCallEdges(edges, seenEdges, candidatesByPath, resolver, candidatesByQualifiedName, prioritizedFiles, fileContents, moduleContexts, maxEdges, callEdgeCounter);
  semanticEdgeCount = callEdgeCounter.value;

  const imports = edges.filter((edge) => edge.kind === 'imports').length;
  const reexports = edges.filter((edge) => edge.kind === 'reexports').length;
  const extendsCount = edges.filter((edge) => edge.kind === 'extends').length;
  const implementsCount = edges.filter((edge) => edge.kind === 'implements').length;
  const calls = edges.filter((edge) => edge.kind === 'calls').length;
  const testedBy = edges.filter((edge) => edge.kind === 'tested_by').length;
  const configuresEdges = edges.filter((edge) => edge.kind === 'configures').length;

  // ============= Phase 2.6: Quality Metrics =============
  const quality = computeQualityMetrics(nodes, edges, lspSymbols, moduleContexts);

  // ============= Phase 2.7: Validation & Orphan Detection =============
  const validation = validateProjectGraph(nodes, edges);

  // ============= Phase 3: LSP 关系增强 =============
  // 注意：这里只是参数配置齐全，真正的 LSP 语义增强是异步的 enrichProjectGraphEdges，
  // 需要调用方拿到这个结果后单独调用并等待完成。这里不能提前把 lspEnhanced
  // 置为 true，否则会出现“参数传对了就显示已增强”但实际从未执行增强的误导性状态。
  // 只有真正跑完 enrichProjectGraphEdges 后，那里才会把 summary.lspEnhanced 置为 true。
  const lspEnhanced = false;

  // Once the semantic budget is reached later phases skip unvisited files.
  const truncated = Boolean(params.truncated) || semanticEdgeCount >= maxEdges;

  return {
    root: params.root,
    tree: params.tree,
    files: prioritizedFiles,
    nodes,
    edges,
    summary: {
      files: prioritizedFiles.length,
      testFiles: nodes.filter((n) => n.kind === 'file' && n.fileType === 'test').length,
      configFiles: nodes.filter((n) => n.kind === 'file' && n.fileType === 'config').length,
      docFiles: nodes.filter((n) => n.kind === 'file' && n.fileType === 'doc').length,
      symbols: nodes.filter((node) => node.kind === 'symbol').length,
      imports,
      reexports,
      extends: extendsCount,
      implements: implementsCount,
      calls,
      testedBy,
      configures: configuresEdges,
      lspSymbols,
      entryPoints: prioritizedFiles.filter((file) => file.entryPoint).length,
      orphanNodes: validation.orphanCount,
      edges: edges.length,
      truncated,
      lspEnhanced,
      validated: validation.valid,
    },
    quality,
    truncated,
  };
}
