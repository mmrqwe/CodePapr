// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { cancelExternalAccessRequests, usePermissionStore } from '../store/permissionStore';
import { PermissionDialog } from './PermissionDialog';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => ({ yolo: false, allowedDirs: [], allowedFiles: [] })),
}));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it.each([
  ['C:/note.txt', true, ['拒绝', '允许此文件']],
  ['//?/F:/new.txt', false, ['拒绝']],
  ['//?/F:/notes/new.txt', false, ['拒绝', '允许此文件夹']],
  ['/notes/note.txt', true, ['拒绝', '允许此文件', '允许此文件夹']],
] as const)('only offers applicable permission scopes for %s', async (path, exists, labels) => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const request = usePermissionStore.getState().requestExternalAccess(path, 'write', '/workspace', exists).catch(() => null);
  try {
    await act(async () => { root.render(<PermissionDialog />); });
    expect(Array.from(container.querySelectorAll('button'), (button) => button.textContent)).toEqual(labels);
    if (labels.length === 1) expect(container.textContent).toContain('根目录');
    act(() => { container.querySelector('button')!.click(); });
    await expect(request).resolves.toMatchObject({ approved: false });
  } finally {
    act(() => root.unmount());
    cancelExternalAccessRequests();
  }
});

it('a double-click on one permission cannot approve the next command', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const store = usePermissionStore.getState();
  const first = store.requestDangerousCommand('first', 'test').catch(() => null);
  const second = store.requestDangerousCommand('second', 'test').catch(() => null);
  const approve = () => container.querySelectorAll('button')[1];
  try {
    await act(async () => { root.render(<PermissionDialog />); });
    const button = approve();
    act(() => { button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); });
    await expect(first).resolves.toBe(true);
    expect(container.textContent).toContain('second');
    act(() => { approve().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })); });
    expect(container.textContent).toContain('second');
    expect(approve()).not.toBe(button);
    act(() => { container.querySelector('button')!.click(); });
    await expect(second).resolves.toBe(false);
  } finally {
    act(() => root.unmount());
    cancelExternalAccessRequests();
  }
});
