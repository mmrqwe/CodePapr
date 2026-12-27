// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModeSelector } from './ModeSelector';
import { getTranslation } from '../../utils/i18n';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('ModeSelector (D-5)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('中文界面显示 i18n appMode 文案（品牌名 App，与 Ask/Plan/Agent 一致）', async () => {
    await act(async () => {
      root.render(
        <ModeSelector mode="app" setMode={() => {}} isLoading={false} lang="zh-CN" sessionLock="app" />,
      );
    });
    const picker = container.querySelector('select')!;
    expect(picker.disabled).toBe(true);
    expect(picker.value).toBe('app');
    expect(picker.options).toHaveLength(1);
    expect(picker.textContent).toContain(getTranslation('zh-CN').appMode);
    expect(getTranslation('zh-CN').appMode).toBe('App');
    expect(getTranslation('zh-TW').appMode).toBe('App');
  });

  it('锁定态 title 走 i18n 键；解锁态 title 展示当前模式', async () => {
    await act(async () => {
      root.render(
        <ModeSelector mode="agent" setMode={() => {}} isLoading={false} lang="en" sessionLock={null} />,
      );
    });
    const select = container.querySelector('select');
    const t = getTranslation('en');
    expect(select?.options).toHaveLength(4);
    expect(select?.getAttribute('aria-label')).toBe(t.currentMode);
    expect(select?.getAttribute('title')).toBe(`${t.currentMode}: ${t.agentMode}`);

    await act(async () => {
      root.render(
        <ModeSelector mode="agent" setMode={() => {}} isLoading={false} lang="en" sessionLock="coding" />,
      );
    });
    expect(select?.getAttribute('title')).toBe(t.codingModeLockedHint);
    expect(Array.from(select!.options, (option) => option.value)).toEqual(['ask', 'plan', 'agent']);
  });
});
