import { errorMessage } from '@codepapr/common';
import type { InvokeFn } from './projectConfigLoader';

export const PROJECT_CONFIG_MAX_BYTES = 300_000;

export function projectFileError(error: unknown, lang?: string): string {
  const message = errorMessage(error);
  const conflict = lang === 'en' ? 'File changed on disk. Review it and try again.'
    : lang === 'zh-TW' ? '檔案已變更，請確認最新內容後重試。' : '文件已变更，请确认最新内容后重试。';
  return message.replace(/FILE_WRITE_CONFLICT[^\r\n]*/g, conflict);
}

/** Rust 把“不存在”和“无权访问”放在同一个错误前缀中，需要看具体原因。 */
export function isMissingProjectFile(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bos error [23]\b|\bENOENT\b|no such file|file not found|^(?:not found|路径不存在):/i.test(message);
}

/** 保留空字符串。只有明确不存在时才返回 null，避免拿默认模板或局部内容覆盖原文件。 */
export async function readProjectFile(
  invoke: InvokeFn,
  workspacePath: string,
  relativePath: string,
  maxBytes = PROJECT_CONFIG_MAX_BYTES,
  lang?: string
): Promise<string | null> {
  let file;
  try {
    file = await invoke<{
      content: string;
      bytes?: number;
      truncatedByRange?: boolean;
      truncatedByBytes?: boolean;
      locationLine?: number | null;
    }>('read_text_file', { workspacePath, relativePath, maxBytes });
  } catch (error) {
    if (isMissingProjectFile(error)) return null;
    throw error;
  }
  if (typeof file?.content !== 'string' || file.truncatedByBytes || file.truncatedByRange ||
      file.locationLine != null || (file.bytes ?? 0) > maxBytes) {
    const message = lang === 'en' ? 'Incomplete read. Saving is disabled.'
      : lang === 'zh-TW' ? '檔案內容不完整，已停用儲存。' : '文件内容不完整，已停用保存。';
    throw new Error(`${relativePath} · ${message}`);
  }
  return file.content;
}

/** 弹窗关闭、重开后，项目内的技能和锁文件仍须按顺序更新。 */
const skillQueues = new Map<string, Promise<void>>();

function queueKey(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^(?:[A-Za-z]:|\/\/)/.test(normalized) ? normalized.toLowerCase() : normalized;
}

export async function waitForSkillOperations(workspacePath: string) {
  await skillQueues.get(queueKey(workspacePath));
}

export function queueSkillOperation<T>(workspacePath: string, run: () => Promise<T>): Promise<T> {
  const key = queueKey(workspacePath);
  const prior = skillQueues.get(key) ?? Promise.resolve();
  const operation = prior.then(run);
  const tail = operation.then(clear, clear);
  skillQueues.set(key, tail);
  function clear() {
    if (skillQueues.get(key) === tail) skillQueues.delete(key);
  }
  return operation;
}
