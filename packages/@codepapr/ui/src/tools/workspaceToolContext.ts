import { invoke } from '@tauri-apps/api/core';
import { IS_LITE } from '../buildFlavor';
import {
  type ToolRegistry,
  type EditHistory,
  summarizeSearchOccurrences,
} from '@codepapr/core';
import { usePermissionStore, isAbsolutePath } from '../store/permissionStore';
import { snapshotCreateWithRetry } from '../utils/snapshot';
import { isMissingProjectFile } from '../utils/projectConfigFiles';
import { lspLanguageFromPath } from '../utils/editorLanguage';
import { createUiWorkspaceHost } from './workspaceHost';
import { workspaceFileVersions } from './workspaceFileVersions';
import { assertReadNotTruncated, MAX_FILE_BYTES } from './workspaceFileChecks';
import { createIntelligenceGraph } from './workspaceIntelligenceGraph';
import {
  extractProjectMapSymbols,
  buildGitUnavailableStatus,
  type WorkspaceMapSymbolSummary,
  type GitStatusSummary,
} from './workspaceToolUtils';
import {
  requireWorkspace,
  type ReadFileResult,
  type WorkspaceMutationListener,
  type RegisterWorkspaceToolsOptions,
} from './workspaceToolHelpers';

export interface WorkspaceToolContextParams {
  registry: ToolRegistry;
  workspacePath: string;
  editHistory?: EditHistory;
  onWorkspaceMutated?: WorkspaceMutationListener;
  options: RegisterWorkspaceToolsOptions;
}

/**
 * 汇集 registerWorkspaceTools 内的共享基础设施：工作区访问、写前读取、AST 预检、
 * LSP 诊断钩子、外部路径授权、项目图缓存与工作区 git 状态。
 * 项目图缓存按工作区注册实例隔离。
 */
export function createWorkspaceToolContext(params: WorkspaceToolContextParams) {
  const { registry, workspacePath, editHistory, onWorkspaceMutated, options } = params;

  const workspace = () => requireWorkspace(workspacePath);
  const notifyWorkspaceMutation = (paths: string[]): void => {
    if (paths.length === 0) {
      return;
    }
    invalidateProjectGraphCache();
    onWorkspaceMutated?.(paths);
  };

  const readBeforeFile = async (relativePath: string): Promise<ReadFileResult | null> => {
    let previous: ReadFileResult;
    try {
      previous = await invoke<ReadFileResult>('read_text_file', {
        workspacePath: workspace(), relativePath, maxBytes: MAX_FILE_BYTES,
      });
    } catch (error) {
      if (isMissingProjectFile(error)) return null;
      throw error;
    }
    assertReadNotTruncated(previous, relativePath);
    return previous;
  };

  const getWorkspaceHost = (signal?: AbortSignal) =>
    createUiWorkspaceHost({
      workspacePath: workspace(),
      editHistory,
      fileVersions: workspaceFileVersions(registry, signal),
      notifyWorkspaceMutation,
      ensureExternalPathAllowed,
      signal,
      mode: options.mode,
    });

  const resolveLanguageId = (relativePath: string): string => {
    const languageId = lspLanguageFromPath(relativePath);
    if (!languageId) {
      throw new Error(`当前文件暂不支持语言服务操作: ${relativePath}`);
    }
    return languageId;
  };

  interface SyntaxCheckResult {
    supported: boolean;
    errorCount: number;
    errors: Array<{ line: number; column: number; kind: string }>;
  }

  const checkSyntax = async (languageId: string, content: string): Promise<SyntaxCheckResult> => {
    if (IS_LITE) return { supported: false, errorCount: 0, errors: [] };
    try {
      return await invoke<SyntaxCheckResult>('check_syntax', { languageId, content });
    } catch {
      return { supported: false, errorCount: 0, errors: [] };
    }
  };

  // AST 预检：比较编辑前后语法错误数，仅当错误数增加（改前合法→改后非法）时拦截、不落盘。
  // 语言无 tree-sitter 支持时降级跳过（返回 note），绝不报错。
  const astPreCheck = async (
    relativePath: string,
    before: string,
    after: string
  ): Promise<{ rejected?: string; note?: string }> => {
    if (IS_LITE) return {};
    const languageId = lspLanguageFromPath(relativePath);
    if (!languageId) {
      return { note: `AST 语法预检跳过：无法识别 ${relativePath} 的语言类型。` };
    }
    const [beforeCheck, afterCheck] = await Promise.all([
      checkSyntax(languageId, before),
      checkSyntax(languageId, after),
    ]);
    if (!beforeCheck.supported || !afterCheck.supported) {
      return { note: `AST 语法预检跳过：${languageId} 无 tree-sitter 语法支持。` };
    }
    if (afterCheck.errorCount > beforeCheck.errorCount) {
      const sample = afterCheck.errors
        .slice(0, 5)
        .map((e) => `L${e.line}:${e.column}(${e.kind})`)
        .join('、');
      return {
        rejected: `AST 语法预检拦截：修改后语法错误从 ${beforeCheck.errorCount} 增至 ${afterCheck.errorCount}（${sample || '未定位到具体位置'}）。修改已取消，请检查括号/引号闭合后重试。`,
      };
    }
    return {};
  };

  // 单次查询绑定修改后的正文。只有服务端明确返回空数组，才可报告没有诊断。
  // 无可用 LSP 时降级跳过（返回 note），绝不报错。
  const lspDiagnosticsHook = async (
    relativePath: string,
    newContent: string,
    signal?: AbortSignal,
  ): Promise<{ diagnostics: unknown[]; note: string }> => {
    if (IS_LITE) return { diagnostics: [], note: '' };
    const languageId = lspLanguageFromPath(relativePath);
    if (!languageId) {
      return { diagnostics: [], note: `LSP 诊断跳过：无法识别 ${relativePath} 的语言类型。` };
    }
    const cancelled = { diagnostics: [], note: '文件已写入，任务取消后跳过 LSP 诊断。' };
    if (signal?.aborted) return cancelled;
    let stop: (() => void) | undefined;
    const interrupted = signal && new Promise<null>(resolve => {
      stop = () => resolve(null);
      signal.addEventListener('abort', stop, { once: true });
    });
    try {
      const request = invoke<{ diagnostics: unknown[] }>('lsp_workspace_diagnostics', {
        workspacePath: workspace(),
        document: { path: relativePath, languageId, content: newContent },
      });
      const result = await (interrupted ? Promise.race([request, interrupted]) : request);
      if (signal?.aborted) return cancelled;
      const fileDiags = result?.diagnostics;
      if (!Array.isArray(fileDiags)) throw new Error('缺少诊断结果');
      if (fileDiags.length === 0) {
        return { diagnostics: [], note: 'LSP 检查通过，无编译错误。' };
      }
      return {
        diagnostics: fileDiags,
        note: `修改已应用，但触发 ${fileDiags.length} 个编译诊断，请检查并继续修复。`,
      };
    } catch {
      return { diagnostics: [], note: `LSP 诊断跳过，${languageId} 暂无有效结果。请运行 diagnostics 复查。` };
    } finally {
      if (stop) signal?.removeEventListener('abort', stop);
    }
  };

  const AMBIGUITY_MATCH_LIMIT = 8;

  // 多处匹配消歧：当 search 命中多于一处且未用 replaceAll 锁定时，返回带行号
  // 与所在符号的富错误文本；无歧义时返回 null，交由 applySearchReplacePatch 正常处理。
  // 注意：expectedOccurrences 只是数量校验器（必须等于实际匹配数），不能消歧——
  // 命中多处时即使它恰好等于实际数，applySearchReplacePatch 仍会因未设 replaceAll
  // 而失败。因此这里不把它当作"已锁定"信号，一律走富错误提示。
  const describeAmbiguousMatches = async (
    relativePath: string,
    content: string,
    search: string,
    replaceAll: boolean | undefined
  ): Promise<string | null> => {
    if (replaceAll) return null;
    const { total, locations } = summarizeSearchOccurrences(content, search, AMBIGUITY_MATCH_LIMIT);
    if (total <= 1) return null;

    let symbols: WorkspaceMapSymbolSummary[] = [];
    try {
      symbols = await extractProjectMapSymbols(relativePath, content);
    } catch {
      symbols = [];
    }
    const sortedSymbols = [...symbols].sort((left, right) => left.line - right.line);
    const enclosingSymbol = (line: number): string | null => {
      let found: WorkspaceMapSymbolSummary | null = null;
      for (const symbol of sortedSymbols) {
        if (symbol.line <= line) {
          found = symbol;
        } else {
          break;
        }
      }
      return found ? `${found.kind} ${found.name}` : null;
    };

    const detailLines = locations.map((loc) => {
      const symbol = enclosingSymbol(loc.line);
      return symbol ? `  L${loc.line}（位于 ${symbol}）` : `  L${loc.line}`;
    });
    const omitted =
      total > locations.length ? `\n  …其余 ${total - locations.length} 处省略` : '';

    return (
      `匹配到 ${total} 处相同文本块，无法确定修改目标。` +
      `请加长 search 纳入上下唯一内容，或设置 replaceAll=true（expectedOccurrences ` +
      `只能校验数量，不能消歧）：\n` +
      detailLines.join('\n') +
      omitted
    );
  };

  const ensureExternalPathAllowed = async (
    relativePath: string | undefined,
    operation: 'read' | 'list' | 'write' | 'execute',
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    if (!relativePath || !isAbsolutePath(relativePath)) return;
    const currentWorkspace = workspace();
    const check = await invoke<{
      path: string;
      canonicalPath: string;
      exists: boolean;
      inWorkspace: boolean;
      allowed: boolean;
      protected: boolean;
    }>('check_external_path', {
      workspacePath: currentWorkspace,
      rawPath: relativePath,
    });
    signal?.throwIfAborted();
    if (check.inWorkspace || check.allowed) return;
    if (check.protected) {
      throw new Error(`安全限制：禁止访问受保护的隐藏目录 ${check.canonicalPath}`);
    }

    const { requestExternalAccess } = usePermissionStore.getState();
    const requestPath = check.exists ? check.canonicalPath : relativePath;
    // signal 把权限请求绑定到本次工具执行：执行被取消时按请求精确回收，
    // 其它并发运行的排队请求不受影响。
    const result = await requestExternalAccess(
      requestPath,
      operation,
      currentWorkspace,
      check.exists,
      signal,
    );
    if (!result.approved) {
      throw new Error(`用户拒绝访问外部路径：${check.canonicalPath}`);
    }
  };

  // 高危命令 Confirm 闸门（WebView JS 宿主入口；与 Rust 侧
  // ensure_dangerous_command_allowed 同一套三值裁决与文案，双宿主对等）：
  // Block 级由 Rust impl 层统一兜底，这里只处理 Confirm——
  // 用户一次性批准 + fail-closed 执行前检查点，批准后仍拒绝则绝不执行。
  const ensureDangerousCommandAllowed = async (
    commandLine: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    let verdict: { verdict: 'block' | 'confirm' | 'allow'; reason?: string };
    try {
      verdict = await invoke<{ verdict: 'block' | 'confirm' | 'allow'; reason?: string }>(
        'classify_dangerous_command',
        { commandLine },
      );
    } catch {
      // classify 命令不可用（非桌面运行时/单测环境）：退回 impl 层 Block 兜底，
      // 保持既有行为，不因闸门自身故障阻断正常命令。
      return;
    }
    if (verdict.verdict !== 'confirm') {
      return;
    }
    const reason = verdict.reason ?? '命令包含破坏性操作，需用户确认。';
    const approved = await usePermissionStore
      .getState()
      .requestDangerousCommand(commandLine, reason, workspace(), signal)
      .catch(() => false);
    if (!approved) {
      throw new Error(
        `用户拒绝执行高危命令：${reason}。请勿改写命令绕过确认；如确有必要，用 question 工具向用户说明理由请求授权，或由用户在终端手动运行。`,
      );
    }
    try {
      await snapshotCreateWithRetry(workspace(), `before-bash: ${commandLine.slice(0, 80)}`, {
        shouldAbort: () => signal?.aborted === true,
      });
    } catch (err) {
      throw new Error(
        `已获用户批准，但执行前检查点创建失败（${err instanceof Error ? err.message : String(err)}）：高危命令必须有回滚兜底，拒绝执行。请先修复工作区 Git 快照仓（或改用内置检查点回滚验证其可用）后重试。`,
      );
    }
  };

  const { buildIntelligenceProjectGraph, invalidateProjectGraphCache } = createIntelligenceGraph(
    workspace, ensureExternalPathAllowed, options.mode === 'app',
  );

  const readGitStatus = async (): Promise<GitStatusSummary> => {
    try {
      const result = await invoke<import('../utils/snapshot').GitStatusResult>('git_status', {
        workspacePath: workspace(),
      });
      return {
        available: result.available,
        isRepo: result.isRepo,
        files: result.entries.map((e) => ({
          path: e.path,
          originalPath: e.oldPath ?? undefined,
          indexStatus: e.indexStatus,
          worktreeStatus: e.worktreeStatus,
          isUntracked: e.isUntracked,
        })),
        raw: '',
        ...(result.branch ? { branch: result.branch } : {}),
        ...(result.headShort ? { headShort: result.headShort } : {}),
        ...(result.message ? { message: result.message } : {}),
      } satisfies GitStatusSummary;
    } catch (error) {
      return buildGitUnavailableStatus((error as Error).message) satisfies GitStatusSummary;
    }
  };

  return {
    registry,
    options,
    editHistory,
    workspace,
    sessionId: options.sessionId,
    notifyWorkspaceMutation,
    readBeforeFile,
    getWorkspaceHost,
    resolveLanguageId,
    astPreCheck,
    lspDiagnosticsHook,
    describeAmbiguousMatches,
    ensureExternalPathAllowed,
    ensureDangerousCommandAllowed,
    buildIntelligenceProjectGraph,
    invalidateProjectGraphCache,
    readGitStatus,
  };
}

export type WorkspaceToolContext = ReturnType<typeof createWorkspaceToolContext>;
