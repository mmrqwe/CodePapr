import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Settings } from '../store/agentStore';
import { normalizeSettings } from '../store/internals/settingsNormalizer';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import {
  flushAppSettingsSaves, hasSettingsConflict, loadAppSettings, queueAppSettingsSave, readSettingsForMerge, saveAppSettings,
} from './appSettingsStorage';

function settings(lang: 'en' | 'zh-TW'): Settings {
  return normalizeSettings({ lang });
}

describe('appSettingsStorage queue', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => ({
      settingsJson: null,
      dbPath: '',
    }));
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns null on an authoritative first-run settings response', async () => {
    await expect(loadAppSettings()).resolves.toBeNull();
  });

  it.each(['', '{', 'null', '[]', '42'])('fails closed for a present invalid settings row (%j)', async (settingsJson) => {
    invokeMock.mockResolvedValueOnce({ settingsJson, dbPath: 'fixture.db' });
    await expect(loadAppSettings()).rejects.toThrow('Stored app settings are invalid');
    expect(invokeMock).toHaveBeenCalledExactlyOnceWith('load_app_settings');
  });

  it('serializes saves so a later save starts only after the earlier one lands', async () => {
    const inFlight: Array<() => void> = [];
    invokeMock.mockImplementation((command: string) => {
      if (command === 'save_app_settings') {
        return new Promise((resolve) => {
          inFlight.push(() => resolve({ settingsJson: null, dbPath: '' }));
        });
      }
      throw new Error(`Unexpected invoke call: ${command}`);
    });

    const first = queueAppSettingsSave(settings('en'));
    const second = queueAppSettingsSave(settings('zh-TW'));

    await Promise.resolve();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    inFlight[0]!();
    await first;
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledTimes(2);

    inFlight[1]!();
    await second;
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('drains work added during shutdown and reports the final outcome', async () => {
    let unblock!: () => void;
    invokeMock.mockReturnValueOnce(new Promise<void>((resolve) => { unblock = resolve; }));
    const first = queueAppSettingsSave(settings('en'));
    const closing = flushAppSettingsSaves();
    invokeMock.mockRejectedValueOnce(new Error('db locked'));
    const second = queueAppSettingsSave(settings('zh-TW'));
    unblock();
    await first;
    await expect(second).rejects.toThrow('db locked');
    await expect(closing).resolves.toBe(false);

    await queueAppSettingsSave(settings('zh-TW'));
    await expect(flushAppSettingsSaves()).resolves.toBe(true);
  });

  it('keeps the chain alive when a save fails', async () => {
    invokeMock
      .mockImplementationOnce(async () => {
        throw new Error('db locked');
      })
      .mockImplementationOnce(async () => ({
        settingsJson: null,
        dbPath: '',
      }));

    await expect(queueAppSettingsSave(settings('en'))).rejects.toThrow('db locked');
    // 失败的保存不阻塞后续保存
    await expect(queueAppSettingsSave(settings('zh-TW'))).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('retries only applied settings on exit, even after a failed draft', async () => {
    await queueAppSettingsSave(settings('en'));
    invokeMock.mockRejectedValueOnce(new Error('draft failed'));
    await expect(queueAppSettingsSave(settings('zh-TW'), { draft: true })).rejects.toThrow('draft failed');
    await expect(flushAppSettingsSaves()).resolves.toBe(true);

    invokeMock.mockRejectedValueOnce(new Error('background failed')).mockRejectedValueOnce(new Error('still busy'));
    await expect(queueAppSettingsSave(settings('en'))).rejects.toThrow('background failed');
    await expect(queueAppSettingsSave(settings('zh-TW'), { draft: true })).rejects.toThrow('still busy');
    await expect(flushAppSettingsSaves()).resolves.toBe(false);
    await queueAppSettingsSave(settings('zh-TW'), { draft: true });
    await expect(flushAppSettingsSaves()).resolves.toBe(true);
  });

  it('saveAppSettings still invokes the backend with the serialized settings', async () => {
    await saveAppSettings(settings('en'));
    expect(invokeMock).toHaveBeenCalledWith('save_app_settings', {
      settingsJson: expect.any(String),
    });
  });

  it('uses the committed revision for each queued save even beyond JS integer precision', async () => {
    invokeMock.mockResolvedValueOnce({ settingsJson: null, revision: '0' });
    await loadAppSettings();
    invokeMock.mockResolvedValueOnce({ revision: '9223372036854775701' });
    invokeMock.mockResolvedValueOnce({ revision: '9223372036854775702' });
    await Promise.all([queueAppSettingsSave(settings('en')), queueAppSettingsSave(settings('zh-TW'))]);
    expect(invokeMock.mock.calls[1]?.[1]).toMatchObject({ expectedRevision: '0' });
    expect(invokeMock.mock.calls[2]?.[1]).toMatchObject({ expectedRevision: '9223372036854775701' });
  });

  it('never drops a stale revision on failure or an automatic retry', async () => {
    invokeMock.mockResolvedValueOnce({ settingsJson: '{}', revision: '21' });
    await loadAppSettings();
    invokeMock.mockRejectedValue(new Error('settings-revision-conflict'));
    await expect(queueAppSettingsSave(settings('en'))).rejects.toThrow();
    await expect(queueAppSettingsSave(settings('zh-TW'))).rejects.toThrow();
    expect(invokeMock.mock.calls.slice(1).map(([, args]) => args.expectedRevision)).toEqual(['21', '21']);
    invokeMock.mockResolvedValueOnce({ settingsJson: '{}', revision: '22' });
    await loadAppSettings();
    invokeMock.mockResolvedValueOnce({ revision: '23' });
    await queueAppSettingsSave(settings('en'));
    expect(invokeMock.mock.calls.at(-1)?.[1]).toMatchObject({ expectedRevision: '22' });
  });

  it('never lets a stale reload consume a newer draft or enable writes against a snapshot it did not show', async () => {
    invokeMock.mockResolvedValueOnce({ settingsJson: '{"lang":"en"}', revision: '10' });
    await loadAppSettings();
    invokeMock.mockRejectedValue(new Error('settings-revision-conflict'));
    await expect(queueAppSettingsSave(settings('zh-TW'))).rejects.toThrow();
    invokeMock.mockResolvedValueOnce({ settingsJson: '{"lang":"zh-CN"}', revision: '11' });
    const delayed = await readSettingsForMerge();
    await expect(queueAppSettingsSave(settings('zh-TW'))).rejects.toThrow();
    expect(delayed.accept).toThrow();
    expect(hasSettingsConflict()).toBe(true);
    await expect(flushAppSettingsSaves()).resolves.toBe(false);

    invokeMock.mockResolvedValueOnce({ settingsJson: '{"lang":"zh-CN"}', revision: '12' });
    const current = await readSettingsForMerge();
    expect(current.baseline).toMatchObject({ lang: 'en' });
    current.accept();
    await expect(flushAppSettingsSaves()).resolves.toBe(true);
    expect(hasSettingsConflict()).toBe(false);
    expect(delayed.accept).toThrow();
    invokeMock.mockResolvedValueOnce({ revision: '13' });
    await queueAppSettingsSave(settings('zh-TW'));
    expect(invokeMock.mock.calls.at(-1)?.[1]).toMatchObject({ expectedRevision: '12' });
  });
});
