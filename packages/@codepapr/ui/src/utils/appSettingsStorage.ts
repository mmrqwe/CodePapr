import { invoke } from '@tauri-apps/api/core';
import type { Settings } from '../store/agentStore';

interface AppSettingsResult {
  settingsJson: string | null;
  dbPath: string;
  revision?: string;
}

// Queued writes from the same load advance together. A reload starts a new
// sequence so an old queued draft cannot inherit the freshly loaded revision.
interface SettingsVersion {
  revision?: string;
  baseline?: Partial<Settings> | null;
  conflicted?: boolean;
}
let version: SettingsVersion = {};
let latestLoad = 0;

function readRevision(result: AppSettingsResult | undefined): string | undefined {
  if (result?.revision === undefined) return undefined; // Older host.
  if (typeof result.revision !== 'string' || !/^[0-9]+$/.test(result.revision)) {
    throw new Error('Invalid settings revision');
  }
  return result.revision;
}

async function readSettings() {
  const result = await invoke<AppSettingsResult>('load_app_settings');
  const settingsJson = result?.settingsJson;
  const revision = readRevision(result);
  if (settingsJson === null) return { revision, baseline: null };
  if (typeof settingsJson !== 'string') throw new Error('Stored app settings are invalid');

  let parsed: unknown;
  try {
    parsed = JSON.parse(settingsJson);
  } catch {
    throw new Error('Stored app settings are invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored app settings are invalid');
  }

  return { revision, baseline: parsed as Partial<Settings> };
}

export async function loadAppSettings(signal?: AbortSignal): Promise<Partial<Settings> | null> {
  const request = ++latestLoad;
  // A connected host can stop replying. Only bound this read, never a write
  // which may still commit. A late read cannot advance the revision.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const snapshot = await Promise.race([
      readSettings(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Settings read timed out')), 30_000);
      }),
    ]);
    if (request === latestLoad && !signal?.aborted) version = snapshot;
    return snapshot.baseline;
  } finally {
    clearTimeout(timer);
  }
}

export function hasSettingsConflict(): boolean {
  return !!version.conflicted;
}

/** Advance the revision only after the caller has validated both snapshots.
 *  On failure keep the old guard and its baseline available for another try. */
export async function readSettingsForMerge() {
  const source = version;
  const load = latestLoad;
  await flushAppSettingsSaves();
  const queue = saveQueue;
  const snapshot = await readSettings();
  return {
    baseline: source.baseline ?? {},
    latest: snapshot.baseline ?? {},
    accept() {
      if (!source.conflicted || source !== version || load !== latestLoad || queue !== saveQueue ||
          snapshot.revision === undefined) throw new Error('Settings changed during reload');
      version = snapshot;
      saveQueue = Promise.resolve(true);
    },
  };
}

function conflict(settings: Settings): Error {
  return new Error(settings.lang === 'en'
    ? 'Settings changed in another window. Open Settings and choose “Merge latest settings”.'
    : settings.lang === 'zh-TW'
      ? '設定已在其他視窗變更，請開啟設定並選擇「合併最新設定」。'
      : '设置已在其他窗口更改，请打开设置并选择“合并最新设置”。');
}

async function saveVersion(settings: Settings, source: SettingsVersion): Promise<void> {
  if (source !== version) throw conflict(settings);
  const expectedRevision = source.revision;
  try {
    const result = await invoke<AppSettingsResult>('save_app_settings', {
      settingsJson: JSON.stringify(settings),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    });
    const revision = readRevision(result);
    if (expectedRevision !== undefined && revision === undefined) throw new Error('Missing settings revision');
    if (source !== version) throw conflict(settings);
    source.revision = revision;
    source.baseline = settings;
    source.conflicted = false;
  } catch (err) {
    if (String(err).includes('settings-revision-conflict')) {
      source.conflicted = true;
      throw conflict(settings);
    }
    throw err;
  }
}

export function saveAppSettings(settings: Settings): Promise<void> {
  return saveVersion(settings, version);
}

// 设置保存串行化：Rust 侧命令在 blocking 线程池上执行，并发调用可能乱序
// 完成，导致旧状态覆盖新状态。所有 fire-and-forget 保存都走本队列，保证
// 后发的保存在先发的落库之后才开始。
let saveQueue: Promise<boolean> = Promise.resolve(true);

export function queueAppSettingsSave(settings: Settings, options?: { draft?: boolean }): Promise<void> {
  const previous = saveQueue;
  const source = version;
  const next = previous.then(() => saveVersion(settings, source));
  saveQueue = next.then(
    () => true,
    // 尚未生效的草稿由用户决定是否重试。它失败时，保留此前已生效设置的重试状态。
    () => source !== version || (options?.draft ? previous : false),
  );
  return next;
}

/** 持续排空退出期间追加的保存。仅最后一次写入失败时才需要重试。 */
export async function flushAppSettingsSaves(): Promise<boolean> {
  for (;;) {
    const pending = saveQueue;
    const saved = await pending;
    if (pending === saveQueue) return saved;
  }
}
