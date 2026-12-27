import { toast } from '../store/toastStore';
import { getTranslation, type Lang } from './i18n';

/** 只在用户点击时生成长文本。剪贴板异常可能包含原文，提示中不直接输出。 */
export async function copyText(text: string | (() => string), lang?: Lang): Promise<void> {
  const t = getTranslation(lang);
  try {
    await navigator.clipboard.writeText(typeof text === 'function' ? text() : text);
    toast.success(t.workspaceGitCopyDone, { durationMs: 1600 });
  } catch {
    toast.error(t.workspaceGitCopyFailed);
  }
}
