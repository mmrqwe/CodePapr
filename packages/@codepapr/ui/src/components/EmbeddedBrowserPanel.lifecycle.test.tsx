// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { EmbeddedBrowserPanel } from './EmbeddedBrowserPanel';
import { useBrowserViewStore } from '../store/browserViewStore';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
const rpc = vi.mocked(invoke);
const browser = useBrowserViewStore.getState;
const fixture = { workspacePath: '/a', startedAt: 1, url: 'http://localhost:8111/', title: 'Fixture' };
let container: HTMLDivElement;
let root: Root;
let resolveNav: (page: typeof fixture) => void;
const render = (workspacePath = '/a', blocked = false) => act(async () => {
  root.render(<EmbeddedBrowserPanel workspacePath={workspacePath} nativeLayerBlocked={blocked} lang="en" />);
});
const navigate = () => act(async () => {
  container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.mocked(listen).mockReset().mockResolvedValue(vi.fn());
  rpc.mockReset().mockImplementation(async cmd => cmd === 'embedded_browser_navigate'
    ? new Promise(done => { resolveNav = done; })
    : null);
  browser().setPageSession(fixture);
  browser().openPanel();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  browser().setPageSession(null);
  browser().closePanel();
  vi.unstubAllGlobals();
});

it('does not reshow a native layer that a modal has covered during navigation', async () => {
  await render();
  await navigate();
  await render('/a', true);
  rpc.mockClear();
  await act(async () => resolveNav({ ...fixture, title: 'Done' }));
  expect(browser().pageSession?.title).toBe('Done');
  expect(rpc).not.toHaveBeenCalledWith('embedded_browser_show', expect.anything());
  await render('/a', false);
  expect(rpc).toHaveBeenCalledWith('embedded_browser_show', { workspacePath: '/a' });
});

it('ignores late navigation and state events after switching workspaces', async () => {
  await render();
  const event = vi.mocked(listen).mock.calls[0][1];
  await navigate();
  const other = { ...fixture, url: 'http://localhost:8222/', workspacePath: '/b' };
  act(() => browser().setPageSession(other));
  await render('/b');
  rpc.mockClear();
  await act(async () => {
    event({ event: 'embedded-browser://state-changed', id: 1, payload: fixture });
    resolveNav(fixture);
  });
  expect(browser().pageSession).toBe(other);
  expect(container.querySelector('input')?.value).toBe(other.url);
  expect(rpc).not.toHaveBeenCalledWith('embedded_browser_show', { workspacePath: '/a' });
});

it('prevents duplicate navigation and does not reopen a closed panel after its request finishes', async () => {
  await render();
  await navigate();
  await navigate();
  expect(rpc.mock.calls.filter(([cmd]) => cmd === 'embedded_browser_navigate')).toHaveLength(1);
  await act(async () => container.querySelectorAll('button')[4].click());
  await act(async () => root.render(null));
  rpc.mockClear();
  await act(async () => resolveNav(fixture));
  expect(browser().pageSession).toBeNull();
  expect(browser().panelOpen).toBe(false);
  expect(rpc).not.toHaveBeenCalledWith('embedded_browser_show', expect.anything());
});

it('reports a failed external browser action and preserves the current page', async () => {
  await render();
  rpc.mockRejectedValueOnce(new Error('Target unavailable'));
  await act(async () => container.querySelectorAll('button')[3].click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Target unavailable');
  expect(browser().pageSession).toBe(fixture);
});

it('lets close finish even when a pending navigation emits one last native state event', async () => {
  await render();
  await navigate();
  const event = vi.mocked(listen).mock.calls[0][1];
  rpc.mockImplementationOnce(async () => {
    event({ event: 'embedded-browser://state-changed', id: 2, payload: { ...fixture, title: 'Stale title' } });
    return { closed: true, workspacePath: '/a' };
  });
  await act(async () => container.querySelectorAll('button')[4].click());
  await act(async () => resolveNav(fixture));
  expect(browser().panelOpen).toBe(false);
  expect(browser().pageSession).toBeNull();
});

it('allows retry when the host cannot close a session', async () => {
  await render();
  rpc.mockRejectedValueOnce(new Error('Host busy'));
  await act(async () => container.querySelectorAll('button')[4].click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Host busy');
  expect(browser().panelOpen).toBe(true);
  expect(browser().pageSession).toBe(fixture);
  await act(async () => container.querySelectorAll('button')[4].click());
  expect(browser().panelOpen).toBe(false);
  expect(browser().pageSession).toBeNull();
});
