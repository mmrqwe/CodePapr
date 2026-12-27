export type ProjectGraphNodeKind = 'file' | 'symbol';
export type ProjectGraphFileType = 'source' | 'test' | 'config' | 'doc' | 'docker' | 'cicd' | 'sql';
export type ProjectGraphEdgeKind = 'contains' | 'imports' | 'reexports' | 'extends' | 'implements' | 'calls' | 'tested_by' | 'configures';
export type ProjectGraphSymbolSource = 'lsp' | 'ast' | 'pattern';
export type LspMode = 'overrides-only' | 'full-integration';

// LSP 增强器接口
export interface LspProjectGraphEnhancer {
  isCancelled?(): boolean;
  // `filePath` 是定义文件；返回项的 `filePath` 是使用点（references 结果）。
  enhanceReferences(
    filePath: string,
    content: string,
    symbols: Array<Pick<ProjectGraphSymbolInput, 'name' | 'line' | 'kind' | 'character'>>
  ): Promise<Array<{ filePath: string; line: number; character: number; fromSymbol?: string; toSymbol?: string }>>;
  enhanceInheritance(
    filePath: string,
    content: string,
    symbols: Array<Pick<ProjectGraphSymbolInput, 'name' | 'line' | 'kind' | 'character'>>
  ): Promise<Array<{ fromSymbol: string; toSymbol: string; kind: 'extends' | 'implements'; toFilePath?: string }>>;
}

export interface ProjectGraphSymbolInput {
  name: string;
  kind: string;
  signature: string;
  line: number;
  /** Lines are one-based. UTF-16 columns are zero-based with an exclusive end. */
  character?: number;
  endLine?: number;
  endCharacter?: number;
  containerName?: string;
  exported: boolean;
  async?: boolean;
}

export interface ProjectGraphFileInput {
  path: string;
  /** Declared Go package when the file header is available. */
  packageName?: string;
  language: string;
  bytes: number;
  symbols: ProjectGraphSymbolInput[];
  stubs?: string[];
  symbolSource?: ProjectGraphSymbolSource;
  entryPoint?: boolean;
  entryPointScore?: number;
}

export interface ProjectGraphFileEntry {
  path: string;
  isDir?: boolean;
}

export interface ProjectGraphFileContent {
  content: string;
  bytes?: number;
}

export interface ProjectGraphNode {
  id: string;
  kind: ProjectGraphNodeKind;
  label: string;
  path: string;
  language?: string;
  bytes?: number;
  fileType?: ProjectGraphFileType;
  symbol?: ProjectGraphSymbolInput;
  symbolSource?: ProjectGraphSymbolSource;
  qualifiedName?: string;
  disambiguated?: boolean;
  entryPoint?: boolean;
  entryPointScore?: number;
}

export interface ProjectGraphEdge {
  id: string;
  kind: ProjectGraphEdgeKind;
  from: string;
  to: string;
  label?: string;
  /** First resolved call for this caller/callee pair. One-based line, zero-based UTF-16 column. */
  line?: number;
  character?: number;
}

export interface ProjectGraphQualityMetrics {
  lspCoverage: number;
  astCoverage: number;
  callGraphPrecision: number;
  importResolutionRate: number;
}

export interface WorkspaceProjectGraphResult {
  root: string;
  tree: string;
  files: ProjectGraphFileInput[];
  nodes: ProjectGraphNode[];
  edges: ProjectGraphEdge[];
  summary: {
    files: number;
    testFiles: number;
    configFiles: number;
    docFiles: number;
    symbols: number;
    imports: number;
    reexports: number;
    extends: number;
    implements: number;
    calls: number;
    testedBy: number;
    configures: number;
    lspSymbols: number;
    entryPoints: number;
    orphanNodes: number;
    edges: number;
    truncated: boolean;
    lspEnhanced?: boolean;
    validated?: boolean;
  };
  quality?: ProjectGraphQualityMetrics;
  truncated: boolean;
  /** 仅包含目录树骨架的降级结果（语义分析失败时回退用） */
  degraded?: boolean;
  /** 降级原因（degraded=true 时给出原因，便于 UI 排查） */
  degradedReason?: string;
}

export interface BuildWorkspaceProjectGraphParams {
  root: string;
  tree: string;
  files: ProjectGraphFileInput[];
  allFiles?: readonly ProjectGraphFileEntry[];
  fileContents?: Record<string, ProjectGraphFileContent>;
  maxEdges?: number;
  truncated?: boolean;
  // LSP 增强选项
  lspMode?: LspMode;
  lspEnhancer?: LspProjectGraphEnhancer;
  lspConcurrency?: number;
}

export type StructuralSymbol = ProjectGraphSymbolInput;
