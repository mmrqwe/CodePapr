// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import license from '../../../../../LICENSE?raw';
import { AboutModal } from './AboutModal';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('shows the packaged version, complete project license and offline third-party notices', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onClose = vi.fn();
  try {
    await act(async () => root.render(<AboutModal lang="zh-CN" onClose={onClose} />));
    const dialog = host.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('v' + version);
    expect(dialog.querySelector('pre')?.textContent).toBe(license.trim());
    const notices = [...dialog.querySelectorAll('button')].find((el) => el.textContent === '第三方软件声明')!;
    await act(async () => notices.click());
    expect(dialog.querySelector('[role="region"]')?.textContent).toContain('d3-force');
    expect(dialog.textContent).toContain('Copyright 2010-2021 Mike Bostock');
    await act(async () => {
      notices.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
