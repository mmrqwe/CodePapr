import { invoke } from '@tauri-apps/api/core';
import type { WorkspaceHostReadTextFileResult } from '@codepapr/core';
import { lspLanguageFromPath } from './editorLanguage';
import { isLspFamilyEnabled } from './lspFamilies';
import { describeLspSupport } from './lspSupport';
import { globalLspPool } from '../tools/workspaceProjectMapLsp';

interface WarmupFileEntry {
  path: string;
  isDir: boolean;
}

const WARMUP_MAX_DEPTH = 8;
const WARMUP_MAX_LANGUAGES = 8;
const WARMUP_MAX_FILE_BYTES = 200_000;

const warmupInFlight = new Map<string, symbol>();
const stopping = new Map<string, Promise<void>>();

/** 覆盖 lsp.rs 全部 family_key，停止任一别名即可命中同一 server_key。 */
const LSP_FAMILY_LANGUAGE_IDS = [
  'typescript', 'python', 'rust', 'go', 'csharp', 'java', 'cpp',
  'html', 'css', 'json', 'yaml', 'shellscript', 'swift', 'sql', 'markdown',
] as const;

/**
 * 关闭工作区时停掉连接池句柄与后端 LSP 进程，避免切换/关闭后孤儿语言服务器继续占资源。
 */
export async function stopWorkspaceLsp(workspacePath: string): Promise<void> {
  if (!workspacePath) {
    return;
  }
  // Invalidate even an old directory scan before awaiting any native calls.
  warmupInFlight.delete(workspacePath);
  const pending = stopping.get(workspacePath);
  if (pending) return pending;
  const close = closeWorkspaceServers(workspacePath);
  stopping.set(workspacePath, close);
  try {
    await close;
  } finally {
    stopping.delete(workspacePath);
  }
}

async function closeWorkspaceServers(workspacePath: string): Promise<void> {
  try {
    await globalLspPool.closeWorkspace?.(workspacePath);
  } catch {
    // 忽略：池可能已空
  }
  await Promise.allSettled(
    LSP_FAMILY_LANGUAGE_IDS.map(async (languageId) => {
      try {
        await invoke('lsp_stop_server', { workspacePath, languageId });
      } catch {
        // 忽略：服务器可能未启动
      }
    }),
  );
}

/**
 * 工作区打开时后台预热 LSP：按文件列表推导语言，并行启动各语言服务器，
 * 并对每种语言的第一个文件发起一次 documentSymbol，让 tsserver/pyright/
 * rust-analyzer 等项目加载与索引尽早开始，而不是等 ProjectGraph 构建时才
 * 卡在冷启动上。
 *
 * 纯 fire-and-forget：任何失败都静默忽略，不影响工作区打开流程。
 */
export async function warmupLspForWorkspace(
  workspacePath: string,
  disabledFamilies: readonly string[] = [],
): Promise<void> {
  if (!workspacePath || warmupInFlight.has(workspacePath)) {
    return;
  }
  const generation = Symbol();
  warmupInFlight.set(workspacePath, generation);
  const current = () => warmupInFlight.get(workspacePath) === generation;
  try {
    // A previous close addresses the same server keys as this new warmup.
    const closing = stopping.get(workspacePath);
    if (closing) {
      await closing;
      if (!current()) return;
    }
    const listResult = await invoke<{ entries?: WarmupFileEntry[] }>('list_workspace_files', {
      workspacePath,
      maxDepth: WARMUP_MAX_DEPTH,
    });
    if (!current()) return;

    const languageFiles = new Map<string, string>();
    for (const entry of listResult?.entries ?? []) {
      if (entry.isDir) continue;
      const languageId = lspLanguageFromPath(entry.path);
      if (!languageId || !describeLspSupport(languageId)) continue;
      if (!isLspFamilyEnabled(disabledFamilies, languageId)) continue;
      if (!languageFiles.has(languageId)) {
        languageFiles.set(languageId, entry.path);
      }
      if (languageFiles.size >= WARMUP_MAX_LANGUAGES) break;
    }

    await Promise.allSettled(
      [...languageFiles.entries()].map(async ([languageId, relativePath]) => {
        try {
          await invoke('lsp_start_server', { workspacePath, languageId });
          if (!current()) return;
          const fileResult = await invoke<WorkspaceHostReadTextFileResult>('read_text_file', {
            workspacePath,
            relativePath,
            maxBytes: WARMUP_MAX_FILE_BYTES,
          });
          if (!current() || fileResult.truncatedByBytes || fileResult.truncatedByRange || fileResult.locationLine != null) return;
          // 由宿主管理临时文档，避免预热覆盖或关闭编辑器已打开的同一文件。
          await invoke('lsp_batch_symbols', {
            workspacePath,
            files: [{ path: relativePath, languageId, content: fileResult.content }],
          });
        } catch {
          // 忽略：预热失败不影响主流程
        }
      })
    );
  } catch {
    // 忽略：目录列表失败时跳过预热
  } finally {
    if (current()) warmupInFlight.delete(workspacePath);
  }
}
