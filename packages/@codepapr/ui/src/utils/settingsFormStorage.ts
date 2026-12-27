import type { Lang } from './i18n';

export function settingsUnavailableMessage(lang: Lang | undefined): string {
  return lang === 'en' ? 'Could not load your settings. Open Settings and retry to enable editing.'
    : lang === 'zh-TW' ? '設定讀取失敗，目前為唯讀。可在設定中重試以重新載入。' : '设置加载失败，当前只读。可在设置中重试以重新加载。';
}

// 一次显式保存可能依次写入应用权限和普通设置。退出时等待整个流程，
// 避免第一步尚未完成，第二步还没进入普通设置队列时便确认退出。
let pending = Promise.resolve();

export function queueSettingsFormSave(save: () => Promise<void>): Promise<void> {
  const next = pending.then(save);
  // 失败由对话框显示，不能阻断后续重试或补写尚未应用的草稿。
  pending = next.catch(() => undefined);
  return next;
}

export async function flushSettingsFormSaves(): Promise<void> {
  for (;;) {
    const current = pending;
    await current;
    if (current === pending) return;
  }
}
