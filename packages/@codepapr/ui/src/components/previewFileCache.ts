import { invoke } from '@tauri-apps/api/core';
import { previewContains } from '../utils/editorLocation';
import type { PreviewLocation } from '../utils/projectDiagnosticLocations';

export const PREVIEW_MAX_BYTES = 300_000;
const MAX_CACHED_FILES = 32;

export interface ReadFileResult {
  content: string;
  startLine?: number;
  truncatedByBytes?: boolean;
  truncatedByRange?: boolean;
  locationLine?: number | null;
}

export function isIncompletePreview(result: ReadFileResult): boolean {
  return result.truncatedByBytes === true || result.truncatedByRange === true || result.locationLine != null;
}

interface PreviewFile {
  content: string;
  truncated: boolean;
  firstLine?: number;
  missingTarget?: boolean;
}

/** 一次工作区版本独占一个缓存，旧请求只能回写它自己的版本。 */
export function createPreviewFileCache(workspacePath: string, version: number) {
  const entries = new Map<string, PreviewFile>();
  const pending = new Map<string, Promise<PreviewFile>>();

  async function read(relativePath: string, prewarm = false): Promise<PreviewFile> {
    const cached = entries.get(relativePath);
    if (cached) return cached;
    const existing = pending.get(relativePath);
    // 选中文件应立即发起读取，不等待可能卡住的预热。
    if (prewarm && existing) return existing;
    const request = invoke<ReadFileResult>('read_text_file', {
      workspacePath,
      relativePath,
      maxBytes: PREVIEW_MAX_BYTES,
    }).then((result) => ({ content: result.content, truncated: isIncompletePreview(result) }));
    pending.set(relativePath, request);
    try {
      const entry = await request;
      if (pending.get(relativePath) === request) {
        entries.set(relativePath, entry);
        if (entries.size > MAX_CACHED_FILES) entries.delete(entries.keys().next().value!);
      }
      return entry;
    } finally {
      if (pending.get(relativePath) === request) pending.delete(relativePath);
    }
  }

  function locate(head: PreviewFile, target: PreviewLocation) {
    if (previewContains(head.content, 1, target, !head.truncated)) return head;
    // The file can change between a search and the click. Never claim a
    // successful jump to a row or column that no longer exists.
    return head.truncated ? undefined : { ...head, missingTarget: true };
  }

  function get(path: string, target?: PreviewLocation) {
    const head = entries.get(path);
    return head && target ? locate(head, target) : head;
  }

  async function readSelected(relativePath: string, target?: PreviewLocation): Promise<PreviewFile> {
    const head = await read(relativePath);
    if (!target) return head;
    const existing = locate(head, target);
    if (existing) return existing;

    // 保留文件头缓存。定位窗口仅属于本次点击，不能供整文件展示或语言服务复用。
    try {
      const part = await invoke<ReadFileResult>('read_text_file', {
        workspacePath, relativePath, maxBytes: PREVIEW_MAX_BYTES, aroundLine: target.line, contextLines: 40,
      });
      const firstLine = part?.startLine ?? 0;
      if (Number.isSafeInteger(firstLine) && firstLine > 0 && typeof part.content === 'string'
          && previewContains(part.content, firstLine, target)) {
        return { content: part.content, firstLine, truncated: true };
      }
    } catch {
      // 按行读取失败仍可查看先前读取的开头，但不能将最后一行标作目标。
    }
    return { ...head, missingTarget: true };
  }

  function invalidate(path: string) {
    entries.delete(path);
    pending.delete(path);
  }

  return { version, read, readSelected, get, invalidate };
}
