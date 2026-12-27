// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AppMarketModal } from './AppMarketModalBody';
import { copy } from './AppMarketModalCopy';
import { filterMarketListings } from './AppMarketModalFilter';
import { useAgentStore } from '../store/agentStore';
import type { PaprAppListing } from '../utils/marketAppTypes';

const { invoke, listings, install, uninstall } = vi.hoisted(() => ({
  invoke: vi.fn(), listings: vi.fn(), install: vi.fn(), uninstall: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('../tools/marketAppApi', () => ({ fetchMarketAppListings: listings }));
vi.mock('../tools/marketAppInstall', () => ({ installMarketApp: install, uninstallMarketApp: uninstall }));
vi.mock('../store/agentStore', async () => {
  const { create } = await import('zustand');
  return { useAgentStore: create(() => ({ settings: { lang: 'en' }, workspacePath: '/one' })) };
});

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
const c = copy('en');
const app: PaprAppListing = {
  id: 'preview', title: '视图', titleEn: 'Preview', name: 'Papr viewer', version: '2.0.0',
  directory: 'apps/preview', kind: 'app', tags: ['images'], description: '查阅', descriptionEn: 'View images',
};

let container: HTMLDivElement;
let root: Root;
const close = vi.fn();
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useAgentStore.setState({ workspacePath: '/one' });
  vi.resetAllMocks();
  listings.mockResolvedValue([app]);
  invoke.mockResolvedValue([]);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

async function render() {
  await act(async () => root.render(<AppMarketModal onClose={close} />));
}
function button(label: string, area: Element = container) {
  const result = [...area.querySelectorAll('button')].find((el) =>
    [el.title, el.getAttribute('aria-label'), el.textContent?.trim()].includes(label));
  if (!result) throw new Error('Missing button ' + label + ' in ' + area.textContent);
  return result;
}
async function click(el: HTMLElement) { await act(async () => el.click()); }
function installed(dual = false) {
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd !== 'scan_workspace_apps') return { content: '' };
    if (!args.workspacePath && !dual) return [];
    return [{ app_id: app.id, scope: args.workspacePath ? 'workspace' : 'global', manifest_json: '{"version":"1.0.0"}' }];
  });
}

it('retries a project install in the same scope and ignores a synchronous second click', async () => {
  install.mockResolvedValueOnce({ ok: false, error: 'Project locked' }).mockResolvedValue({ ok: true });
  await render();
  const add = button(c.installWorkspace);
  await act(async () => { add.click(); add.click(); });
  expect(install).toHaveBeenCalledTimes(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Project locked');
  await click(button(c.retry));
  expect(install.mock.calls.map(([options]) => options.scope)).toEqual(['workspace', 'workspace']);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('button button')).toBeNull();
});

it('shows failed updates inside details, keeps the correct scope, and clears filtered-out details', async () => {
  installed();
  install.mockRejectedValue(new Error('Disk full'));
  await render();
  await click(button(c.detail + ' · Preview'));
  const details = container.querySelector('aside')!;
  expect(details.textContent).toContain(c.updateAvailable);
  expect(details.textContent).toContain('Not declared');
  await click(button(c.update, details));
  expect(details.querySelector('[role="alert"]')?.textContent).toContain('Disk full');
  await click(button(c.retry, details));
  expect(install.mock.calls.map(([options]) => options.scope)).toEqual(['workspace', 'workspace']);
  await click(button(c.filterPlugins));
  expect(container.querySelector('aside')).toBeNull();
  expect(container.textContent).toContain(c.empty);
});

it('confirms the specific copy, defaults to keeping data, and reconfirms a failed uninstall', async () => {
  installed(true);
  uninstall.mockResolvedValue({ ok: false, error: 'In use' });
  await render();
  await click(button(c.detail + ' · Preview'));
  const details = container.querySelector('aside')!;
  await click(button(c.uninstall + ' · ' + c.installedGlobal, details));
  const dialog = container.querySelector('[role="dialog"] [role="dialog"]')!;
  expect(dialog.querySelector('h2')?.textContent).toContain(c.installedGlobal);
  expect(dialog.querySelector('input')?.checked).toBe(true);
  await click(button(c.uninstallConfirmAction, dialog));
  expect(uninstall).toHaveBeenCalledWith({ appId: app.id, scope: 'global', purgeData: false, workspacePath: '/one' });
  expect(details.textContent).toContain('In use');
  await click(button(c.retry, details));
  expect(uninstall).toHaveBeenCalledOnce();
  const confirm = container.querySelector('[role="dialog"] [role="dialog"]')!;
  expect(confirm.contains(document.activeElement)).toBe(true);
  await act(async () => {
    confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(close).not.toHaveBeenCalled();
});

it('keeps a late registry response from replacing the new workspace list', async () => {
  let finish!: (value: PaprAppListing[]) => void;
  listings.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await render();
  await act(async () => useAgentStore.setState({ workspacePath: '/two' }));
  await act(async () => finish([{ ...app, id: 'old', titleEn: 'Previous workspace' }]));
  expect(container.textContent).toContain('Preview');
  expect(container.textContent).not.toContain('Previous workspace');
});

it('matches names and both translations independently of the display language', () => {
  for (const term of ['视图', 'Papr VIEWER', '查阅', 'images']) {
    expect(filterMarketListings([app], 'all', null, term, 'en')).toEqual([app]);
  }
});
