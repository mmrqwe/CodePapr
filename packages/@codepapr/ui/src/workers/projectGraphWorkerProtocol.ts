import type { WorkspaceProjectGraphResult } from '@codepapr/core';
import type { BuildWorkspaceProjectGraphParams } from '../tools/workspaceProjectGraphShared';
import type {
  WorkspaceListEntry,
  WorkspaceMapSymbolSummary,
} from '../tools/workspaceToolUtils';

export interface ProjectGraphWorkerBuildRequest {
  type: 'build';
  projectMapParams: {
    rootRelativePath?: string;
    entries: WorkspaceListEntry[];
    fileContents: Record<string, { content: string; bytes: number }>;
    symbolOverrides: Record<string, WorkspaceMapSymbolSummary[] | null | undefined>;
    maxTreeEntries: number;
    maxStubsPerFile: number;
    truncated: boolean;
  };
  projectGraphParams: {
    entries: WorkspaceListEntry[];
    fileContents: Record<string, { content: string; bytes: number }>;
    symbolOverrides: Record<string, WorkspaceMapSymbolSummary[] | null | undefined>;
    maxEdges: number;
  };
}

export interface ProjectGraphWorkerProgressMessage {
  type: 'progress';
  phase: 'building-map' | 'building-graph';
}

export interface ProjectGraphWorkerResultMessage {
  type: 'result';
  projectGraph: WorkspaceProjectGraphResult;
}

export interface ProjectGraphWorkerErrorMessage {
  type: 'error';
  error: string;
}

// Tools have already resolved host and AST symbols. Preserve that map
// instead of recomputing approximations with the synchronous extractor.
export type ProjectGraphWorkerRequest = ProjectGraphWorkerBuildRequest | {
  type: 'from-map';
  projectGraphParams: BuildWorkspaceProjectGraphParams;
};

export type ProjectGraphWorkerMessage =
  | ProjectGraphWorkerProgressMessage
  | ProjectGraphWorkerResultMessage
  | ProjectGraphWorkerErrorMessage;
