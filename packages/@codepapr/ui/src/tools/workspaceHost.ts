import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../buildFlavor';
import type {
  EditHistory, WorkspaceHost, WorkspaceHostReadTextFileResult, WorkspaceLanguageServiceRequestOptions,
} from '@codepapr/core';
import { assertAgentCodePaprAccess, assertShellCodePaprAccess } from './codepaprAgentAccess';
import { assertReadNotTruncated, assertWritableText, MAX_FILE_BYTES, writeCheckedTextFile } from './workspaceFileChecks';
import { writeWorkspaceBatch } from './workspaceFileBatch';
import type { WriteTextFileResult } from './workspaceToolHelpers';
import { type WorkspaceFileVersions, workspaceFileKey } from './workspaceFileVersions';
import { digestCanonical } from '../utils/messageBatchEncoding';

interface ListFilesResult {
  root?: string;
  entries: Array<{
    path: string;
    name: string;
    isDir: boolean;
    bytes: number;
  }>;
  truncated?: boolean;
}

// 原生端用临时文件完成原子替换后才返回字节数和原编码。回执完整时不再走一次全文 IPC。
function matchesWriteReceipt(result: WriteTextFileResult, path: string | undefined, content: string): boolean {
  if (!path || result?.path !== path || result.change?.kind !== 'updated') return false;
  switch (result.encoding) {
    case 'utf-8':
    case 'utf-8-bom':
      return result.bytes === new TextEncoder().encode(content).length + (result.encoding === 'utf-8-bom' ? 3 : 0);
    case 'utf-16le':
    case 'utf-16be':
      return result.bytes === content.length * 2 || result.bytes === content.length * 2 + 2;
    default:
      return false;
  }
}

interface CommandResult {
  command: string;
  args: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface LspRequestEnvelope<T> {
  message: { result: T };
  expectedDigests?: Record<string, string>;
}

export function createUiWorkspaceHost(params: {
  workspacePath: string;
  editHistory?: EditHistory;
  fileVersions?: WorkspaceFileVersions;
  notifyWorkspaceMutation?: (paths: string[]) => void;
  signal?: AbortSignal;
  mode?: 'ask' | 'plan' | 'agent' | 'app';
  ensureExternalPathAllowed?: (
    path: string | undefined,
    operation: 'read' | 'list' | 'write' | 'execute',
    signal?: AbortSignal,
  ) => Promise<void>;
}): WorkspaceHost {
  const mode = params.mode ?? 'agent';
  const { signal } = params;
  // 每次语言服务操作独占一个 host。第一次读到的正文是生成编辑位置的依据。
  const originals = new Map<string, string>();
  const expectedDigests = new Map<string, string>();
  const authorize = async (path: string | undefined, operation: 'read' | 'list' | 'write' | 'execute') => {
    signal?.throwIfAborted();
    await params.ensureExternalPathAllowed?.(path, operation, signal);
    signal?.throwIfAborted();
  };
  const readOriginal = async (relativePath: string) => {
    const file = await invoke<WorkspaceHostReadTextFileResult>('read_text_file', {
      workspacePath: params.workspacePath, relativePath, maxBytes: MAX_FILE_BYTES,
    });
    assertReadNotTruncated(file, relativePath);
    return file;
  };
  return {
    workspacePath: params.workspacePath,
    async listFiles(options) {
      await authorize(options.relativePath, 'list');
      assertAgentCodePaprAccess(options.relativePath, 'list', mode);
      return await invoke<ListFilesResult>('list_workspace_files', {
        workspacePath: params.workspacePath,
        relativePath: options.relativePath,
        maxDepth: options.maxDepth,
        includeCodepaprApps: mode === 'app',
      });
    },
    async readTextFile(options) {
      await authorize(options.relativePath, 'read');
      assertAgentCodePaprAccess(options.relativePath, 'read', mode);
      const file = await invoke<WorkspaceHostReadTextFileResult>('read_text_file', {
        workspacePath: params.workspacePath,
        relativePath: options.relativePath,
        maxBytes: options.maxBytes,
        startLine: options.startLine,
        endLine: options.endLine,
        aroundLine: options.aroundLine,
        contextLines: options.contextLines,
      });
      signal?.throwIfAborted();
      if (file.truncatedByBytes || file.truncatedByRange || file.locationLine != null) {
        throw new Error('文件 ' + options.relativePath + ' 读取不完整或已截断，无法提交给语言服务。');
      }
      // Shared language tools reread every target before publishing a batch, even
      // when the analyzer proposed an edit for a different open document.
      const expected = expectedDigests.size
        ? expectedDigests.get(workspaceFileKey(params.workspacePath, options.relativePath))
        : undefined;
      const original = originals.get(options.relativePath);
      if ((original !== undefined && original !== file.content)
        || (expected !== undefined && await digestCanonical(file.content) !== expected)) {
        throw new Error(`文件 ${options.relativePath} 在语言服务分析期间已修改，请重新读取后重试。`);
      }
      originals.set(options.relativePath, file.content);
      return file;
    },
    async writeTextFile(options) {
      await authorize(options.relativePath, 'write');
      assertAgentCodePaprAccess(options.relativePath, 'write', mode);
      assertWritableText(options.content, options.relativePath);
      const before = await readOriginal(options.relativePath);
      await params.fileVersions?.check(params.workspacePath, options.relativePath, {
        path: before.path ?? options.relativePath, content: before.content,
      });
      signal?.throwIfAborted();
      const original = originals.get(options.relativePath);
      if (original !== undefined && before.content !== original) {
        throw new Error(`文件 ${options.relativePath} 在语言服务分析期间已修改，请重新读取后重试。`);
      }
      const result = await writeCheckedTextFile(params.workspacePath, options.relativePath, options.content, before.content);
      originals.delete(options.relativePath);
      if (!matchesWriteReceipt(result, before.path, options.content)) {
        const verified = await invoke<WorkspaceHostReadTextFileResult>('read_text_file', {
          workspacePath: params.workspacePath,
          relativePath: options.relativePath,
          maxBytes: MAX_FILE_BYTES,
        });
        assertReadNotTruncated(verified, options.relativePath);
        if (verified.path !== before.path || verified.content !== options.content) {
          throw new Error(`文件 ${options.relativePath} 写入后路径或内容验证失败，请重新读取后检查。`);
        }
      }
      const path = result.path === before.path ? result.path : options.relativePath;
      params.fileVersions?.remember(params.workspacePath, options.relativePath, options.content, before.path);
      params.editHistory?.record({
        path,
        before: before.content,
        after: options.content,
      });
      params.notifyWorkspaceMutation?.([path]);
      return { ...result, path };
    },
    async writeTextFiles(edits) {
      const { workspacePath, editHistory, fileVersions, notifyWorkspaceMutation } = params;
      const targets = new Map<string, string>();
      // Complete authorization and version checks before publishing the first file.
      for (const { relativePath, original, content } of edits) {
        await authorize(relativePath, 'write');
        assertAgentCodePaprAccess(relativePath, 'write', mode);
        assertWritableText(content, relativePath);
        if (originals.get(relativePath) !== original) {
          throw new Error(`文件 ${relativePath} 与语言服务的原文不一致，请重新读取后重试。`);
        }
        const file = await readOriginal(relativePath);
        if (!file.path || file.content !== original) throw new Error(`文件 ${relativePath} 已修改，请重新读取后重试。`);
        await fileVersions?.check(workspacePath, relativePath, { path: file.path, content: original });
        targets.set(relativePath, file.path);
      }
      const applied = await writeWorkspaceBatch(
        edits.map(({ relativePath, content, original }) => ({ path: relativePath, before: original, after: content })),
        {
          workspacePath, signal, notifyWorkspaceMutation, label: '语言服务',
          readCurrent: async (path) => {
            const file = await readOriginal(path);
            if (targets.get(path) !== file.path) throw new Error(`文件 ${path} 已改变，请重新读取后重试。`);
            return file;
          },
        },
      );
      for (const { path, before, after } of applied) {
        originals.delete(path);
        fileVersions?.remember(workspacePath, path, after, targets.get(path));
        editHistory?.record({ path, before, after });
      }
      notifyWorkspaceMutation?.(applied.map(entry => entry.path));
    },
    async runCommand(options) {
      await authorize(options.workdir, 'execute');
      assertShellCodePaprAccess(
        [options.command, ...(options.args ?? [])].join(' '),
        mode,
        options.workdir
      );
      return await invoke<CommandResult>('run_workspace_command', {
        workspacePath: params.workspacePath,
        command: options.command,
        args: options.args,
        timeoutSeconds: options.timeoutSeconds,
        workdir: options.workdir,
      });
    },
    languageService: IS_LITE ? undefined : {
      async request<TResult, TParams>(options: WorkspaceLanguageServiceRequestOptions<TParams>) {
        await authorize(options.relativePath, 'read');
        assertAgentCodePaprAccess(options.relativePath, 'read', mode);
        const content = options.content ?? (await readOriginal(options.relativePath)).content;
        signal?.throwIfAborted();
        const result = await invoke<LspRequestEnvelope<TResult>>('lsp_request_document', {
          workspacePath: params.workspacePath,
          document: { path: options.relativePath, languageId: options.languageId, content },
          method: options.method,
          params: options.params,
        });
        signal?.throwIfAborted();
        if (!result?.message || !('result' in result.message)) throw new Error('未收到语言服务结果。');
        expectedDigests.clear();
        for (const [path, digest] of Object.entries(result.expectedDigests ?? {})) {
          const key = workspaceFileKey(params.workspacePath, path);
          if (expectedDigests.has(key) && expectedDigests.get(key) !== digest) {
            throw new Error('语言服务返回的文件版本不一致，请重新读取 ' + path);
          }
          expectedDigests.set(key, digest);
        }
        return result.message.result;
      },
    },
  };
}
