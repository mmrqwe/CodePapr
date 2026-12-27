// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { normalizeSettings, useAgentStore, type Settings } from '../store/agentStore';
import { loadAppSettings } from '../utils/appSettingsStorage';
import { OnboardingPanel } from './OnboardingPanel';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const rpc = vi.mocked(invoke);
const dismiss = vi.fn();
let latest: Settings;
let container: HTMLDivElement;
let root: Root;
const input = () => container.querySelector<HTMLInputElement>('#onboarding-key')!;
const submit = () => container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
const clickSubmit = () => act(async () => { submit().click(); });
const writes = () => rpc.mock.calls.filter(([command]) => command === 'save_app_settings');

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal ??= () => {};
  HTMLDialogElement.prototype.close ??= () => {};
  dismiss.mockClear();
  const initial = normalizeSettings(useAgentStore.getInitialState().settings);
  latest = { ...initial, experimentalVoice: true };
  rpc.mockReset().mockResolvedValueOnce({ settingsJson: null, revision: '0' });
  await loadAppSettings();
  useAgentStore.setState({
    settings: initial, settingsLoaded: true, _settingsPersistable: true,
    workspacePath: '/active', _agent: null,
  });
  rpc.mockImplementation(async (cmd, args) => {
    if (cmd === 'load_app_settings') return { settingsJson: JSON.stringify(latest), revision: '2' };
    if (cmd !== 'save_app_settings') return;
    if ((args as { expectedRevision?: string }).expectedRevision !== '2') throw new Error('settings-revision-conflict');
    return { revision: '3' };
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => { root.render(<OnboardingPanel onDismiss={dismiss} onOpenFullSettings={vi.fn()} />); });
  expect(hasUnsavedDrafts()).toBe(false);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), 'draft-fixture');
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await clickSubmit();
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps the quick setup draft across an unrelated change and waits for an explicit save', async () => {
  expect(hasUnsavedDrafts()).toBe(true);
  expect(submit().textContent).toContain('重新读取');
  rpc.mockRejectedValueOnce(new Error('read failed'));
  await clickSubmit();
  expect(input().value).toBe('draft-fixture');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('读取失败');
  await clickSubmit();
  expect(input().value).toBe('draft-fixture');
  expect(writes()).toHaveLength(1);
  expect(useAgentStore.getState().workspacePath).toBe('/active');
  expect(hasUnsavedDrafts()).toBe(true);
  await clickSubmit();
  expect(writes()[1]?.[1]).toMatchObject({ expectedRevision: '2' });
  expect(useAgentStore.getState().settings).toMatchObject({ experimentalVoice: true, apiKey: 'draft-fixture' });
  expect(hasUnsavedDrafts()).toBe(false);
  expect(dismiss).toHaveBeenCalledOnce();
});

it.each([{ baseURL: 'https://new.invalid/v1' }, { apiKey: 'other-fixture' }, { apiMode: 'custom' as const }])(
  'keeps input visible without attaching it to a changed provider or replacing a new credential',
  async (patch) => {
    latest.modelProfiles = latest.modelProfiles.map(p => p.id === latest.primaryProfileId ? { ...p, ...patch } : p);
    await clickSubmit();
    expect(input().value).toBe('draft-fixture');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('完整设置');
    expect(container.textContent).not.toMatch(/draft-fixture|other-fixture|new.invalid/);
    expect(submit().disabled).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(dismiss).not.toHaveBeenCalled();
  },
);
