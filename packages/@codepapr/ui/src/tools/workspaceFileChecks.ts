import type { WorkspaceHostReadTextFileResult } from '@codepapr/core';
import { invoke } from '@tauri-apps/api/core';
import type { WriteTextFileResult } from './workspaceToolHelpers';

/** 与桌面宿主的 MAX_READ_BYTES 和 MAX_WRITE_BYTES 对齐。 */
export const MAX_FILE_BYTES = 20_000_000;

/** 局部内容不得用作全文写回，也不能作为撤销备份。 */
export function assertReadNotTruncated(result: WorkspaceHostReadTextFileResult, relativePath: string): void {
  if (typeof result?.content !== 'string') {
    throw new Error('未读到文件原文，已取消写入，请重新读取 ' + relativePath);
  }
  if (result.truncatedByRange || result.locationLine != null) {
    throw new Error(`文件 ${relativePath} 仅读取了部分行或带有行号定位，已取消修改。请使用不含行号的文件路径重试。`);
  }
  if (result.truncatedByBytes || result.bytes > MAX_FILE_BYTES) {
    throw new Error(`文件 ${relativePath} 超过 20MB 上限，无法完整备份。请先缩小文件，再用 write 工具重写整个文件。`);
  }
}

/** 在宿主落盘时校验读到的原文，null 只允许创建此前不存在的文件。 */
export async function writeCheckedTextFile(
  workspacePath: string, relativePath: string, content: string, original: string | null,
): Promise<WriteTextFileResult> {
  try {
    return await invoke<WriteTextFileResult>('write_text_file', {
      workspacePath, relativePath, content, expectedOriginal: { content: original },
    });
  } catch (error) {
    if (!String(error).includes('FILE_WRITE_CONFLICT')) throw error;
    throw new Error('文件 ' + relativePath + ' 已被其他操作修改，已保留最新内容。请重新读取后重试。');
  }
}

/** 避免把已知不可写的大内容传给语法检查器和 IPC。实际编码由宿主再次检查。 */
export function assertWritableText(content: string, relativePath: string): void {
  if (content.length <= MAX_FILE_BYTES / 3) return;
  if (content.length > MAX_FILE_BYTES || new TextEncoder().encode(content).length > MAX_FILE_BYTES) {
    throw new Error(`文件 ${relativePath} 写入内容超过 20MB 上限，请缩小文件后重试。`);
  }
}
