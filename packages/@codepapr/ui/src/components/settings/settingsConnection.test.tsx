// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { normalizeSettings } from '../../store/internals/settingsNormalizer';
import { getTranslation } from '../../utils/i18n';
import { SettingsLlmTab } from './SettingsLlmTab';
import { SettingsSearchTab } from './SettingsSearchTab';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const t = getTranslation('en');
const view = document.createElement('div');
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.appendChild(view);
  root = createRoot(view);
});

afterEach(() => {
  act(() => root.unmount());
  view.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps traditional labels and accepts a blank intermediate edit in the tool limit', async () => {
  const tw = getTranslation('zh-TW');
  let local = normalizeSettings({ lang: 'zh-TW', maxToolRounds: 500, fastModelEnabled: true, mentorEnabled: false });
  const render = () => root.render(<SettingsLlmTab local={local} currentLang="zh-TW" t={tw}
    update={update => { local = { ...local, ...update }; render(); }} />);
  await act(async () => render());
  for (const word of ['已啟用', '已關閉', '無需 Key', '多模態', '執行控制參數']) expect(view.textContent).toContain(word);
  const field = view.querySelector<HTMLInputElement>(`input[title="${tw.maxToolRounds}"]`)!;
  const type = (value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(field.checkValidity()).toBe(true);
  await type('');
  expect(field.value).toBe('');
  expect(local.maxToolRounds).toBe(500);
  await type('1e3');
  expect(local.maxToolRounds).toBe(1000);
  await type('8');
  expect(field.checkValidity()).toBe(true);
  expect(local.maxToolRounds).toBe(8);
});

it('cancels a connection test when changing the model in the same role and ignores its late reply', async () => {
  const modelProfiles = ['first', 'second'].map(id => ({
    id, name: 'Local', apiMode: 'local' as const, apiFormat: 'openai' as const, model: id,
    baseURL: 'https://fixture.test/v1', apiKey: '', maxTokens: 4096,
  }));
  let local = normalizeSettings({ modelProfiles, primaryProfileId: 'first' });
  const render = () => root.render(<SettingsLlmTab local={local} currentLang="en" t={t}
    update={update => { local = { ...local, ...update }; render(); }} />);
  const result = () => Response.json({
    choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  });
  let finish!: () => void;
  const fetchMock = vi.fn<typeof fetch>()
    .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(result()); }))
    .mockResolvedValueOnce(result());
  vi.stubGlobal('fetch', fetchMock);
  await act(async () => render());
  const testButton = () => view.querySelector<HTMLButtonElement>('button[aria-label$="· Primary Model"]')!;
  const select = view.querySelector<HTMLSelectElement>('select[aria-label="Primary Model"]')!;
  const switchTo = (id: string) => act(() => {
    select.value = id;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });

  await act(async () => testButton().click());
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const signal = fetchMock.mock.calls[0]![1]!.signal;
  await switchTo('second');
  expect(testButton().getAttribute('aria-disabled')).toBe('false');
  expect(signal?.aborted).toBe(true);
  await act(async () => finish());
  expect(view.textContent).not.toContain(t.llmTestSuccess);
  await act(async () => testButton().click());
  expect(view.textContent).toContain(t.llmTestSuccess);
  await switchTo('first');
  expect(view.textContent).not.toContain(t.llmTestSuccess);
});

it('does not offer to enable a different SearXNG address when an old probe succeeds', async () => {
  let finish!: () => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ ok: true, message: 'Old search result' });
  })).mockResolvedValueOnce({ ok: false, message: 'New search result' });
  let local = normalizeSettings({ searxngEnabled: false, searxngBaseUrl: 'https://old.test' });
  const render = () => root.render(<SettingsSearchTab local={local} currentLang="en" t={t}
    update={update => { local = { ...local, ...update }; render(); }} />);
  await act(async () => render());
  const testButton = view.querySelector('button')!;
  await act(async () => testButton.click());
  expect(invoke).toHaveBeenCalledWith('test_searxng_connection', { baseUrl: 'https://old.test' });
  const address = view.querySelector<HTMLInputElement>('input[type="text"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(address, 'https://new.test');
    address.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(testButton.getAttribute('aria-disabled')).toBe('false');
  await act(async () => testButton.click());
  expect(invoke).toHaveBeenLastCalledWith('test_searxng_connection', { baseUrl: 'https://new.test' });
  await act(async () => finish());
  expect(view.textContent).toContain('New search result');
  expect(view.textContent).not.toContain('Old search result');
  expect(view.textContent).not.toContain(t.searxngTestEnableNow);
});

it('keeps short keys, URL credentials and echoed custom headers out of profile cards and connection feedback', async () => {
  const apiKey = 'q9r';
  const header = 'fixture-header-value';
  const baseURL = 'https://fixture.test/v1?tenant=staging&api_key=demo-parameter';
  const profile = {
    id: 'relay', name: 'Relay', apiMode: 'custom' as const, apiFormat: 'openai' as const, model: 'test',
    apiKey, baseURL, maxTokens: 4096, extraHeaders: { 'X-Project': header },
  };
  const local = normalizeSettings({ modelProfiles: [profile], primaryProfileId: 'relay' });
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ error: { message: 'Rejected ' + apiKey + ' or ' + header } }, { status: 400 }),
  ));
  await act(async () => root.render(<SettingsLlmTab local={local} currentLang="en" t={t} update={vi.fn()} />));
  await act(async () => view.querySelector<HTMLButtonElement>('button[aria-label$="· Primary Model"]')!.click());
  expect(view.querySelector('[role="alert"]')?.textContent).toContain('Rejected');
  expect(view.textContent).toContain('tenant=staging');
  expect(view.textContent).not.toContain(apiKey);
  expect(view.textContent).not.toContain(header);
  expect(view.textContent).not.toContain('demo-parameter');
  expect(view.querySelector('[title*="demo-parameter"]')).toBeNull();
  expect(local.modelProfiles).toMatchObject([profile]);
});
