// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { normalizeSettings } from '../../store/internals/settingsNormalizer';
import { getTranslation } from '../../utils/i18n';
import { SettingsAdvancedTab } from './SettingsAdvancedTab';
import { tabResetKeys } from './constants';

vi.mock('../../utils/pathComparison', () => ({ detectPlatform: () => 'win32' }));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('offers hardware by default and lets either browser engine opt into software rendering', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const t = getTranslation('zh-CN');
  const update = vi.fn();
  try {
    for (const browserEngine of ['embedded', 'headless'] as const) {
      const local = normalizeSettings({ browserEngine });
      act(() => root.render(
        <SettingsAdvancedTab local={local} update={update} t={t} currentLang="zh-CN" />
      ));
      const control = container.querySelector<HTMLSelectElement>(`select[aria-label="${t.browserRendering}"]`)!;
      expect(control.value).toBe('auto');
      control.value = 'software';
      act(() => { control.dispatchEvent(new Event('change', { bubbles: true })); });
      expect(update).toHaveBeenCalledWith({ browserSoftwareRendering: true });
      update.mockClear();
      expect(tabResetKeys(local.apiMode).advanced).toContain('browserSoftwareRendering');
    }
  } finally {
    act(() => root.unmount());
  }
});

it('binds numeric scan controls to labels and clamps depth to the native scanner limit', () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const t = getTranslation('en');
  const update = vi.fn();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  try {
    act(() => root.render(
      <SettingsAdvancedTab local={normalizeSettings()} update={update} t={t} currentLang="en" />
    ));
    for (const [name, key, input, expected] of [
      [t.projectGraphMaxDepthLabel, 'projectGraphMaxDepth', '42', 20],
      [t.projectGraphMaxEdgesLabel, 'projectGraphMaxEdges', '500', 500],
      [t.projectGraphMaxFilesLabel, 'projectGraphMaxFiles', '-1', 0],
      [t.projectGraphMaxTreeEntriesLabel, 'projectGraphMaxTreeEntries', '100', 100],
    ] as const) {
      const label = Array.from(container.querySelectorAll('label')).find((l) => l.textContent === name);
      expect(label?.control).toBeInstanceOf(HTMLInputElement);
      setter.call(label!.control, input);
      act(() => { label!.control!.dispatchEvent(new Event('input', { bubbles: true })); });
      expect(update).toHaveBeenCalledWith({ [key]: expected });
    }
  } finally {
    act(() => root.unmount());
  }
});
