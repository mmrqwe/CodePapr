// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';
import { normalizeSettings, useAgentStore, type Settings } from '../store/agentStore';
import { getBuiltinTheme } from '../theme/themes';
import { loadAppSettings } from '../utils/appSettingsStorage';
import { getTranslation, type Lang } from '../utils/i18n';
import { SettingsModal } from './SettingsModal';
import type { SettingsTab } from './settings/types';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('./ProjectGraphKnowledgeGraph', () => ({
  default: ({ onOpen }: { onOpen: (file: string, line: number) => void }) =>
    <button onClick={() => onOpen('src/a.ts', 12)}>src/a.ts</button>,
}));
const rpc = vi.mocked(invoke);
let root: Root;
let host: HTMLDivElement;
const field = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
const button = (text: string) => Array.from(host.querySelectorAll('button')).find(el => el.textContent === text)!;
const click = (el: HTMLElement) => act(async () => { el.click(); });
const save = () => click(button(t.save));
const confirm = () => host.querySelector<HTMLButtonElement>('[data-action="confirm-delete"]')!;
const writes = () => rpc.mock.calls.filter(([name]) => name === 'save_app_settings')
  .map(([, args]) => JSON.parse((args as { settingsJson: string }).settingsJson) as Settings);
const t = getTranslation('en');

function input(node: HTMLElement, text: string) {
  act(() => {
    node.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value')!.set!.call(node, text);
    node.dispatchEvent(new Event(node.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
}

async function open(tab: SettingsTab, lang: Lang = 'en') {
  useAgentStore.setState({
    settings: normalizeSettings({ lang, projectGraphMaxFiles: 800, chatRenderBatchRounds: 5 }),
    showSettings: true, settingsLoaded: true, _settingsPersistable: true, workspacePath: '', _agent: null,
  });
  await act(async () => root.render(<SettingsModal initialTab={tab} />));
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  rpc.mockReset().mockResolvedValueOnce({ settingsJson: null });
  await loadAppSettings();
  rpc.mockReset().mockResolvedValue(null);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it('keeps a rejected import in memory across tabs and clears its fields only after a valid import', async () => {
  await open('appearance');
  const name = () => field('input[placeholder="Name"]');
  const mode = () => host.querySelector<HTMLSelectElement>('select[aria-label="' + t.themeCustomMode + '"]')!;
  input(name(), 'My theme');
  input(mode(), 'light');
  input(field('textarea'), '{invalid');
  await click(button(t.themeCustomImportBtn));
  expect(host.textContent).toContain('Invalid JSON');
  await click(button(t.settingsGeneralTab));
  expect(hasUnsavedDrafts()).toBe(true);
  await save();
  expect(confirm()).toBeTruthy();
  expect(writes()).toEqual([]);
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await click(button(t.settingsAppearanceTab));
  expect(name().value).toBe('My theme');
  expect(mode().value).toBe('light');
  expect(field('textarea').value).toBe('{invalid');
  input(field('textarea'), JSON.stringify(getBuiltinTheme('paper-light')!.tokens));
  await click(button(t.themeCustomImportBtn));
  expect(name().value).toBe('');
  expect(field('textarea').value).toBe('');
  expect(writes()).toEqual([]);
  await save();
  expect(confirm()).toBeNull();
  expect(writes()[0]!.customThemes[writes()[0]!.lightTheme]).toMatchObject({ name: 'My theme', mode: 'light' });
});

it('saves only ordinary edits after explicit discard of pending theme JSON, even on another tab', async () => {
  await open('appearance');
  input(field('textarea'), 'unimported-fixture');
  input(field('input[type=number]'), '8');
  await click(button(t.settingsAdvancedTab));
  await save();
  expect(confirm()).toBeTruthy();
  expect(writes()).toEqual([]);
  await click(confirm());
  expect(writes()[0]?.chatRenderBatchRounds).toBe(8);
  expect(JSON.stringify(writes())).not.toContain('unimported-fixture');
});

it('preserves the draft on a failed save and on a graph jump, then accepts the original export format', async () => {
  await open('appearance');
  const json = JSON.stringify({ name: 'Cloud', mode: 'light', tokens: getBuiltinTheme('paper-light')!.tokens });
  input(field('textarea'), json);
  input(field('input[type=number]'), '11');
  rpc.mockRejectedValueOnce(new Error('disk full'));
  await save();
  await click(confirm());
  expect(host.textContent).toContain('disk full');
  expect(field('textarea').value).toBe(json);
  rpc.mockImplementation(async command => command === 'load_projectgraph_cache' ? JSON.stringify({
    projectGraph: { nodes: [{ id: 'a', label: 'a.ts', path: 'src/a.ts', kind: 'file' }], edges: [], summary: { files: 1 } },
  }) : null);
  await act(async () => { useAgentStore.setState({ workspacePath: '/one' }); });
  // Revert the ordinary preference so only the unfinished theme keeps settings open.
  input(field('input[type=number]'), '5');
  await click(button(t.settingsLspTab));
  expect(button(t.settingsLspGraphOpen).disabled).toBe(false);
  await click(button(t.settingsLspGraphOpen));
  await click(button('src/a.ts'));
  expect(useAgentStore.getState()).toMatchObject({
    showSettings: true, _pendingSelectLocation: { workspacePath: '/one', path: 'src/a.ts', line: 12 },
  });
  await click(button(t.settingsAppearanceTab));
  expect(field('textarea').value).toBe(json);
  await click(button(t.themeCustomImportBtn));
  await save();
  const last = writes().at(-1)!;
  expect(last.customThemes[last.lightTheme]).toMatchObject({ name: 'Cloud', mode: 'light' });
});

it.each(['zh-CN', 'zh-TW', 'en'] as const)('allows deleting and retyping a labelled number before saving in %s', async lang => {
  const text = getTranslation(lang);
  await open('appearance', lang);
  const selects = host.querySelectorAll('select');
  expect(selects[0].labels?.[0]?.textContent).toBe(text.themeLightSelect);
  expect(selects[1].labels?.[0]?.textContent).toBe(text.themeDarkSelect);
  expect(selects[2].getAttribute('aria-label')).toBe(text.themeCustomMode);
  expect(field('textarea').getAttribute('aria-label')).toBe(text.themeCustomImportJson);
  const rounds = field('input[type=number]');
  expect(rounds.labels?.[0]?.textContent).toBe(text.chatRenderBatchRounds);
  input(rounds, '');
  expect(rounds.value).toBe('');
  expect(hasUnsavedDrafts()).toBe(false);
  input(rounds, '2');
  input(rounds, '29');
  expect(document.activeElement).toBe(rounds);
  await click(button(text.save));
  expect(writes()[0]?.chatRenderBatchRounds).toBe(29);
});

it('leaves graph limits intact when cleared, retains localized tips, and applies second and token bounds before blur', async () => {
  await open('advanced');
  const files = field('input[title="' + t.projectGraphMaxFilesHint + '"]');
  input(files, '');
  expect(hasUnsavedDrafts()).toBe(false);
  const timeout = field('input[title="' + t.streamIdleTimeoutLabel + '"]');
  input(timeout, '2000');
  expect(files.value).toBe('800');
  const tokens = field('input[title="' + t.verifierMaxTokensHint + '"]');
  input(tokens, '12');
  expect(timeout.value).toBe('1800');
  expect(document.activeElement).toBe(tokens);
  await save();
  expect(writes()[0]).toMatchObject({ projectGraphMaxFiles: 800, streamIdleTimeoutMs: 1_800_000, verifierMaxTokens: 100 });
});

it('keeps separate subagent limits, arrows by one round and clamps mentor consultations before saving', async () => {
  await open('mentor');
  const rounds = () => field('input[title="' + t.maxToolRounds + '"]');
  expect(rounds().labels?.[0]?.textContent).toBe(t.maxToolRounds);
  expect(rounds().step).toBe('1');
  input(rounds(), '800');
  await click(button(t.subAgentScout));
  expect(rounds().value).not.toBe('800');
  input(rounds(), '0');
  await click(button(t.subAgentMentor));
  input(field('input[title="' + t.maxMentorConsultationsHint + '"]'), '12');
  await save();
  expect(writes()[0]).toMatchObject({ exploreMaxToolRounds: 500, scoutMaxToolRounds: 1, maxMentorConsultations: 10 });
});
