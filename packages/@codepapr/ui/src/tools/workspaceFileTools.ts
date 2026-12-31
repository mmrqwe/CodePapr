import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../buildFlavor';
import {
  asString,
  asOptionalString,
  asOptionalNumber,
  asOptionalBoolean,
  asOptionalPositiveInteger,
  asPatchArray,
  SearchReplaceDiffError,
} from '@codepapr/core';
import type { IImageContent } from '@codepapr/types';
import { toolByName } from './workspaceToolDefinitions';
import { workspaceFileKey, workspaceFileVersions } from './workspaceFileVersions';
import { readWorkspaceFile } from './workspaceFileRead';
import { assertReadNotTruncated, assertWritableText, MAX_FILE_BYTES, writeCheckedTextFile } from './workspaceFileChecks';
import {
  LIST_SYMBOL_FILE_LIMIT,
  LIST_SYMBOL_FILE_MAX_BYTES,
  LIST_SYMBOLS_PER_FILE,
  extractFileSymbols,
  type ListFilesArgs,
  type ListFilesResult,
  type ReadFileArgs,
  type ReadFileResult,
  type ReadImageFileArgs,
  type ReadImageFileResult,
  type WriteFileArgs,
  type WriteFileResult,
  type ApplyPatchArgs,
  type ApplyPatchResult,
  type ApplyDiffArgs,
  type ApplyDiffFileResult,
  type ApplyDiffResult,
} from './workspaceToolHelpers';
import { applySearchReplaceDiff, applySearchReplacePatch } from './workspaceToolUtils';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { assertWriteVerified, writeWorkspaceBatch } from './workspaceFileBatch';
import { toolFilePath, withoutFileLocation } from '../utils/toolFilePath';
import { type WorkspaceToolContext } from './workspaceToolContext';
import { isMemoryFilePath, MEMORY_WRITE_INTERCEPT_NOTE } from '../utils/memoryFile';
import { assertAgentCodePaprAccess, effectiveCodePaprMode } from './codepaprAgentAccess';

/**
 * v5：MEMORY.md 是记忆管家与面板的领地，Agent 的 write/patch/diff 一律拒绝。
 */
function assertNotMemoryFileWrite(relativePath: string): void {
  if (isMemoryFilePath(relativePath)) {
    throw new Error(MEMORY_WRITE_INTERCEPT_NOTE);
  }
}

function extractFilePath(args: Record<string, unknown>, paramName = 'relativePath'): string {
  return asString(toolFilePath(args), paramName);
}

/** 位置标记仅用于读取。写入前统一路径，以便权限检查和多次补丁都指向同一个完整文件。 */
function extractWritePath(args: Record<string, unknown>): string {
  return asString(withoutFileLocation(extractFilePath(args)), 'relativePath');
}

function asFileText(value: unknown, name: 'content' | 'search' | 'replace'): string {
  if (typeof value !== 'string') {
    throw new Error(`${name} 必须是字符串`);
  }
  return value;
}

export function registerWorkspaceFileTools(ctx: WorkspaceToolContext): void {
  const {
    registry,
    workspace,
    readBeforeFile,
    astPreCheck,
    lspDiagnosticsHook,
    describeAmbiguousMatches,
    ensureExternalPathAllowed,
    notifyWorkspaceMutation,
    editHistory,
    options,
  } = ctx;
  // app 模式或 in-app agent（appAccess.allowCodepaprApps）放行 .CodePapr/apps
  const agentMode = options.mode ?? 'agent';
  const assertCodePapr = (
    path: string | undefined,
    op: 'read' | 'write' | 'list',
    appAccess?: { allowCodepaprApps?: boolean }
  ): void => {
    if (path && isMemoryFilePath(path) && op === 'write') {
      return;
    }
    assertAgentCodePaprAccess(path, op, effectiveCodePaprMode(agentMode, appAccess));
  };
  const includeCodePaprAppsFor = (appAccess?: { allowCodepaprApps?: boolean }): boolean =>
    effectiveCodePaprMode(agentMode, appAccess) === 'app';

  registry.register(toolByName('workspace_list_files'), async (args: Record<string, unknown>, context) => {
    const parsed: ListFilesArgs = {
      relativePath: toolFilePath(args),
      maxDepth: asOptionalNumber(args.maxDepth),
    };
    await ensureExternalPathAllowed(parsed.relativePath, 'list', context?.signal);
    assertCodePapr(parsed.relativePath, 'list', context?.appAccess);
    const result = await invoke<ListFilesResult>('list_workspace_files', {
      workspacePath: workspace(),
      relativePath: parsed.relativePath,
      maxDepth: parsed.maxDepth,
      includeCodepaprApps: includeCodePaprAppsFor(context?.appAccess),
    });

    // 轻量逐文件符号：对代码文件附带顶层符号大纲（AST，无 AST 支持或失败则跳过该文件）
    const symbolsByFile: Record<string, string> = {};
    const codeFiles = IS_LITE ? [] : result.entries
      .filter((e) => !e.isDir && e.bytes <= LIST_SYMBOL_FILE_MAX_BYTES && lspLanguageFromPath(e.path))
      .slice(0, LIST_SYMBOL_FILE_LIMIT);
    await Promise.all(
      codeFiles.map(async (e) => {
        try {
          const languageId = lspLanguageFromPath(e.path);
          const file = await invoke<ReadFileResult>('read_text_file', {
            workspacePath: workspace(),
            relativePath: e.path,
            maxBytes: LIST_SYMBOL_FILE_MAX_BYTES,
          });
          const symbols = await extractFileSymbols(languageId, file.content);
          const topLevel = symbols.filter((s) => !s.containerName).slice(0, LIST_SYMBOLS_PER_FILE);
          if (topLevel.length > 0) {
            symbolsByFile[e.path] = topLevel.map((s) => `${s.name} (${s.kind})`).join(', ');
          }
        } catch {
          // 单文件符号提取失败则跳过（降级）
        }
      })
    );

    const note = result.truncated
      ? '（列表已截断，仅返回部分条目；请改用 relativePath 指定目录或降低 maxDepth 分批浏览）'
      : undefined;

    return { ...result, symbolsByFile, note };
  });

  registry.register(toolByName('workspace_read_file'), async (args: Record<string, unknown>, context) => {
    const versions = workspaceFileVersions(registry, context?.signal);
    const parsed: ReadFileArgs = {
      relativePath: extractFilePath(args, 'relativePath'),
      maxBytes: asOptionalNumber(args.maxBytes),
      startLine: asOptionalNumber(args.startLine),
      endLine: asOptionalNumber(args.endLine),
      aroundLine: asOptionalNumber(args.aroundLine),
      contextLines: asOptionalNumber(args.contextLines),
      symbol: asOptionalString(args.symbol),
    };
    await ensureExternalPathAllowed(parsed.relativePath, 'read', context?.signal);
    assertCodePapr(parsed.relativePath, 'read', context?.appAccess);
    const result = await readWorkspaceFile(workspace(), parsed);
    if (!result.truncatedByRange && !result.truncatedByBytes && !context?.signal?.aborted
      && typeof result.content === 'string' && (result.locationLine == null || result.truncatedByRange === false)) {
      versions.remember(workspace(), withoutFileLocation(parsed.relativePath), result.content, result.path);
    }
    return result;
  });

  registry.register(toolByName('workspace_read_image'), async (args: Record<string, unknown>, context) => {
    const parsed: ReadImageFileArgs = {
      relativePath: extractFilePath(args, 'relativePath'),
      maxBytes: asOptionalNumber(args.maxBytes),
    };
    await ensureExternalPathAllowed(parsed.relativePath, 'read', context?.signal);
    assertCodePapr(parsed.relativePath, 'read', context?.appAccess);
    const result = await invoke<ReadImageFileResult>('read_image_file', {
      workspacePath: workspace(),
      relativePath: parsed.relativePath,
      maxBytes: parsed.maxBytes,
    });
    const images: IImageContent[] = [{
      mediaType: result.mediaType,
      data: result.data,
      // 工具读图的原文件本就在工作区内：引用源路径即可（不落副本），
      // 转录持久化时 data 会被 redactImagePayloadsForTranscript 置空，
      // path 留作历史溯源。
      path: result.path,
    }];
    return {
      path: result.path,
      mediaType: result.mediaType,
      bytes: result.bytes,
      __images: images,
    };
  });

  registry.register(toolByName('workspace_write_file'), async (args: Record<string, unknown>, context) => {
    const versions = workspaceFileVersions(registry, context?.signal);
    const parsed: WriteFileArgs = {
      relativePath: extractWritePath(args),
      content: asFileText(args.content, 'content'),
    };
    assertWritableText(parsed.content, parsed.relativePath);
    await ensureExternalPathAllowed(parsed.relativePath, 'write', context?.signal);
    assertNotMemoryFileWrite(parsed.relativePath);
    assertCodePapr(parsed.relativePath, 'write', context?.appAccess);

    const original = await readBeforeFile(parsed.relativePath);
    context?.signal?.throwIfAborted();
    await versions.check(workspace(), parsed.relativePath, original);
    const before = original?.content ?? null;
    context?.signal?.throwIfAborted();

    const notes: string[] = [];
    const preCheck = await astPreCheck(parsed.relativePath, before ?? '', parsed.content);
    if (preCheck.rejected) {
      throw new Error(preCheck.rejected);
    }
    if (preCheck.note) {
      notes.push(preCheck.note);
    }

    context?.signal?.throwIfAborted();
    const result = await writeCheckedTextFile(workspace(), parsed.relativePath, parsed.content, before);

    const verified = await invoke<ReadFileResult>('read_text_file', {
      workspacePath: workspace(),
      relativePath: parsed.relativePath,
      maxBytes: MAX_FILE_BYTES,
    });
    assertWriteVerified(verified, parsed.content, parsed.relativePath);
    versions.remember(workspace(), parsed.relativePath, parsed.content, verified.path);

    editHistory?.record({
      path: result.path,
      before,
      after: parsed.content,
    });
    notifyWorkspaceMutation([result.path]);
    const diag = IS_LITE ? undefined : await lspDiagnosticsHook(parsed.relativePath, parsed.content, context?.signal);
    if (diag) notes.push(diag.note);
    return {
      ...result,
      ...(diag && { diagnostics: diag.diagnostics }),
      notes,
    } satisfies WriteFileResult;
  });


  registry.register(toolByName('workspace_apply_patch'), async (args: Record<string, unknown>, context) => {
    const versions = workspaceFileVersions(registry, context?.signal);
    const parsed: ApplyPatchArgs = {
      relativePath: extractWritePath(args),
      search: asFileText(args.search, 'search'),
      replace: asFileText(args.replace, 'replace'),
      replaceAll: asOptionalBoolean(args.replaceAll, 'replaceAll'),
      expectedOccurrences: asOptionalPositiveInteger(args.expectedOccurrences, 'expectedOccurrences'),
    };
    await ensureExternalPathAllowed(parsed.relativePath, 'write', context?.signal);
    assertCodePapr(parsed.relativePath, 'write', context?.appAccess);

    const current = await invoke<ReadFileResult>('read_text_file', {
      workspacePath: workspace(),
      relativePath: parsed.relativePath,
      maxBytes: MAX_FILE_BYTES,
    });
    context?.signal?.throwIfAborted();
    assertReadNotTruncated(current, parsed.relativePath);
    const ambiguity = await describeAmbiguousMatches(
      parsed.relativePath,
      current.content,
      parsed.search,
      parsed.replaceAll
    );
    if (ambiguity) {
      throw new Error(ambiguity);
    }
    const patched = applySearchReplacePatch(current.content, {
      search: parsed.search,
      replace: parsed.replace,
      replaceAll: parsed.replaceAll,
      expectedOccurrences: parsed.expectedOccurrences,
    });

    assertNotMemoryFileWrite(parsed.relativePath);
    assertWritableText(patched.content, parsed.relativePath);

    // 前置 AST 语法预检：仅当修改引入新语法错误时拦截、不落盘（语言不支持则降级跳过）
    const notes: string[] = [];
    const preCheck = await astPreCheck(parsed.relativePath, current.content, patched.content);
    if (preCheck.rejected) {
      throw new Error(preCheck.rejected);
    }
    if (preCheck.note) {
      notes.push(preCheck.note);
    }

    context?.signal?.throwIfAborted();
    const result = await writeCheckedTextFile(workspace(), parsed.relativePath, patched.content, current.content);

    // 写后验证：重读确认文件内容与写入一致
    const verified = await invoke<ReadFileResult>('read_text_file', {
      workspacePath: workspace(),
      relativePath: parsed.relativePath,
      maxBytes: MAX_FILE_BYTES,
    });
    assertWriteVerified(verified, patched.content, parsed.relativePath);
    versions.remember(workspace(), parsed.relativePath, patched.content, verified.path);

    editHistory?.record({
      path: result.path,
      before: current.content,
      after: patched.content,
    });
    notifyWorkspaceMutation([result.path]);
    const diag = IS_LITE ? undefined : await lspDiagnosticsHook(parsed.relativePath, patched.content, context?.signal);
    if (diag) notes.push(diag.note);

    return {
      ...result,
      replacements: patched.replacements,
      ...(diag && { diagnostics: diag.diagnostics }),
      notes,
    } satisfies ApplyPatchResult;
  });

  registry.register(toolByName('workspace_apply_diff'), async (args: Record<string, unknown>, context) => {
    const versions = workspaceFileVersions(registry, context?.signal);
    const parsed: ApplyDiffArgs = {
      patches: asPatchArray(args.patches).map((patch) => ({
        relativePath: extractWritePath(patch),
        search: asFileText(patch.search, 'search'),
        replace: asFileText(patch.replace, 'replace'),
        replaceAll: asOptionalBoolean(patch.replaceAll, 'replaceAll'),
        expectedOccurrences: asOptionalPositiveInteger(patch.expectedOccurrences, 'expectedOccurrences'),
      })),
    };
    const uniquePaths = [...new Set(parsed.patches.map((patch) => patch.relativePath))];
    const fileContents: Record<string, string> = Object.create(null);
    const workspacePath = workspace();
    const firstRequest = new Map<string, string>();
    const aliases = new Map<string, string>();
    const resolvedPaths = new Map<string, string>();
    const readCurrent = async (relativePath: string) => {
      const current = await invoke<ReadFileResult>('read_text_file', {
        workspacePath, relativePath, maxBytes: MAX_FILE_BYTES,
      });
      assertReadNotTruncated(current, relativePath);
      if (aliases.has(relativePath) && firstRequest.get(current.path) !== relativePath) {
        throw new Error(`文件 ${relativePath} 的目标路径已变化，请重新读取后重试。`);
      }
      return current;
    };

    for (const relativePath of uniquePaths) {
      // 每个原始请求独立授权，宿主的解析结果只用于核对身份，不能替换写入路径。
      assertNotMemoryFileWrite(relativePath);
      await ensureExternalPathAllowed(relativePath, 'write', context?.signal);
      assertCodePapr(relativePath, 'write', context?.appAccess);
      const current = await readCurrent(relativePath);
      context?.signal?.throwIfAborted();
      const resolved = asString(current.path, 'path');
      assertNotMemoryFileWrite(resolved);
      assertCodePapr(resolved, 'write', context?.appAccess);
      const key = workspaceFileKey(workspacePath, relativePath);
      if (resolvedPaths.has(key) && resolvedPaths.get(key) !== resolved) {
        throw new Error(`文件 ${relativePath} 多次解析的目标路径不一致，已取消修改。`);
      }
      resolvedPaths.set(key, resolved);
      const owner = firstRequest.get(resolved) ?? relativePath;
      if (fileContents[owner] !== undefined && fileContents[owner] !== current.content) {
        throw new Error(`文件 ${relativePath} 与 ${owner} 的快照不一致，请重新读取后重试。`);
      }
      firstRequest.set(resolved, owner);
      aliases.set(relativePath, owner);
      fileContents[owner] = current.content;
    }

    let diff;
    try {
      diff = applySearchReplaceDiff(fileContents, parsed.patches.map(patch => ({
        ...patch, relativePath: aliases.get(patch.relativePath)!,
      })));
    } catch (error) {
      if (error instanceof SearchReplaceDiffError && !error.patch.replaceAll) {
        const { patch, patchNumber, content } = error;
        const ambiguity = await describeAmbiguousMatches(
          patch.relativePath, content, patch.search, patch.replaceAll,
        );
        if (ambiguity) {
          throw new Error(`补丁 ${patchNumber} (${patch.relativePath}) 应用失败: ${ambiguity}`);
        }
      }
      throw error;
    }

    const writeFiles = diff.files;

    // 前置 AST 语法预检：任一文件引入新语法错误则整体拦截、全部不落盘（语言不支持则降级跳过）
    const notes: string[] = [];
    for (const file of writeFiles) {
      context?.signal?.throwIfAborted();
      assertWritableText(file.content, file.path);
      const preCheck = await astPreCheck(file.path, fileContents[file.path] ?? '', file.content);
      if (preCheck.rejected) {
        throw new Error(`${file.path}: ${preCheck.rejected}`);
      }
      if (preCheck.note) {
        notes.push(`${file.path}: ${preCheck.note}`);
      }
    }

    const files: ApplyDiffFileResult[] = [];

    const applied = await writeWorkspaceBatch(
      writeFiles.map(({ path, content }) => ({ path, before: fileContents[path], after: content })),
      { workspacePath, signal: context?.signal, readCurrent, notifyWorkspaceMutation, label: 'patch' },
    );

    // 全部落盘后先登记撤销记录和文件变更，不让可选的诊断延迟或中断登记。
    for (const [index, file] of writeFiles.entries()) {
      const result = applied[index].result;
      const resolved = resolvedPaths.get(workspaceFileKey(workspacePath, file.path));
      versions.remember(workspacePath, file.path, file.content, resolved);
      editHistory?.record({
        path: result.path,
        before: fileContents[file.path] ?? null,
        after: file.content,
      });
      files.push({
        ...result,
        patches: file.patches,
        replacements: file.replacements,
        ...(!IS_LITE && { diagnostics: [] }),
      });
    }

    notifyWorkspaceMutation(files.map((file) => file.path));

    const batchSize = 4;
    for (let offset = 0; !IS_LITE && offset < writeFiles.length; offset += batchSize) {
      if (context?.signal?.aborted) {
        notes.push('文件已写入，任务取消后跳过其余 LSP 诊断。');
        break;
      }
      const batch = writeFiles.slice(offset, offset + batchSize);
      const results = await Promise.all(batch.map(file => lspDiagnosticsHook(file.path, file.content, context?.signal)));
      results.forEach((diag, index) => {
        files[offset + index].diagnostics = diag.diagnostics;
        notes.push(`${batch[index].path}: ${diag.note}`);
      });
    }

    return {
      files,
      totalFiles: diff.totalFiles,
      totalPatches: diff.totalPatches,
      totalReplacements: diff.totalReplacements,
      notes,
    } satisfies ApplyDiffResult;
  });

}
