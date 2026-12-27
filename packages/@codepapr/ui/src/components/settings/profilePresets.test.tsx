// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ModelProfile } from '../../store/internals/types';
import { getTranslation } from '../../utils/i18n';
import { ProfileEditorModal } from './ProfileEditorModal';

const t = getTranslation('en');
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

async function editor(run: (host: HTMLElement, onSave: ReturnType<typeof vi.fn>) => Promise<void>,
  patch?: Partial<ModelProfile>) {
  const profile: ModelProfile = {
    id: 'p', name: 'My model', apiMode: 'custom', apiFormat: 'openai', model: 'gpt-6-luna',
    maxTokens: 4096, baseURL: 'https://api.openai.com/v1', apiKey: 'test', thinkingEnabled: true,
    thinkingEffort: 'high', ...patch,
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const onSave = vi.fn();
  try {
    await act(async () => root.render(<ProfileEditorModal profile={profile} isOpen
      onSave={onSave} onClose={() => {}} t={t} currentLang="en" />));
    await run(host, onSave);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

function selectWith(host: HTMLElement, label: string) {
  return [...host.querySelectorAll('select')].find(el => [...el.options].some(x => x.text === label))!;
}

function select(el: HTMLSelectElement, text: string) {
  return act(() => {
    el.value = [...el.options].find(x => x.text === text)!.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function save(host: HTMLElement) {
  return act(() => [...host.querySelectorAll('button')].find(x => x.textContent === t.saveProfile)!.click());
}

it.each([
  ['GPT-6.3 Astra', 'gpt-6.3-astra'], ['GPT-6 Luna', 'gpt-6-luna'], ['GPT-5.6 Luna', 'gpt-5.6-luna'],
])('offers %s over Responses without switching existing profiles', (display, model) =>
  editor(async (host, onSave) => {
    const label = 'OpenAI (' + display + ' · Responses)';
    const presets = selectWith(host, label);
    expect(presets?.value).toBe('');
    await select(presets, label);
    expect(selectWith(host, 'low').value).toBe('medium');
    if (model === 'gpt-6.3-astra') {
      expect([...selectWith(host, 'low').options].map(x => x.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      id: 'p', name: 'My model', apiKey: 'test', model, apiFormat: 'response', thinkingEffort: 'medium',
    }));
  }));

it('explains the tool restriction on official Luna Chat and keeps text-only settings', () =>
  editor(async (host, onSave) => {
    expect(host.textContent).toContain('Chat Completions');
    expect(host.textContent).toContain('none');
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ thinkingEffort: 'high' }));
  }));

it('allows an empty custom effort to be filled in even when an edit matches a preset', () =>
  editor(async (host, onSave) => {
    const selectEffort = selectWith(host, t.thinkingEffortCustom);
    await select(selectEffort, t.thinkingEffortCustom);
    const input = [...host.querySelectorAll('input')].find(el => el.placeholder === t.thinkingEffortCustomPlaceholder)!;
    expect(input).toBeTruthy();
    for (const value of ['high', 'high-plus']) {
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(input.isConnected).toBe(true);
    }
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ thinkingEffort: 'high-plus' }));
  }, { baseURL: 'https://gateway.test/v1' }));

const button = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll('button')].find(el => el.textContent?.trim() === label)!;

function typeIn(field: HTMLInputElement, value: string) {
  return act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('updates the original built-in name until the user edits it', () =>
  editor(async (host, onSave) => {
    const label = 'OpenAI (GPT-6.3 Astra · Responses)';
    const presets = selectWith(host, label);
    const name = host.querySelector<HTMLInputElement>('[aria-label="Profile Name"]')!;
    await select(presets, label);
    expect(name.value).toBe('OpenAI GPT-6.3 Astra');
    await select(presets, 'OpenAI (GPT-6 Luna · Responses)');
    expect(name.value).toBe('OpenAI GPT-6 Luna');
    await typeIn(name, 'My team');
    await select(presets, label);
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'My team', model: 'gpt-6.3-astra' }));
  }, { id: 'profile-deepseek', name: 'DeepSeek 官方', apiMode: 'deepseek', baseURL: '', apiKey: '' }));

it('keeps the original name behind an English built-in label when reapplying its preset', () =>
  editor(async (host, onSave) => {
    const label = 'DeepSeek Official (Pro)';
    const presets = selectWith(host, label);
    await select(presets, 'OpenAI (GPT-6 Luna · Responses)');
    await select(presets, label);
    expect(host.querySelector<HTMLInputElement>('[aria-label="Profile Name"]')?.value).toBe(t.deepseekOfficial);
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'DeepSeek 官方' }));
  }, { id: 'profile-deepseek', name: 'DeepSeek 官方', apiMode: 'deepseek', baseURL: '', apiKey: '' }));

it('uses localized template names on new profiles and preserves the name typed by the user', () =>
  editor(async (host, onSave) => {
    const label = 'DeepSeek Official (Pro)';
    const presets = selectWith(host, label);
    const name = host.querySelector<HTMLInputElement>('[aria-label="Profile Name"]')!;
    expect(host.querySelector<HTMLInputElement>('[aria-label="API Base URL"]')?.placeholder).not.toMatch(/\p{Script=Han}/u);
    await select(presets, label);
    expect(name.value).toBe('DeepSeek Official');
    await select(presets, 'Volcengine Ark (Doubao Seed 2.1 Pro · Responses)');
    expect(name.value).toBe('Volcengine Ark Doubao Seed 2.1 Pro');
    await typeIn(name, '实验室');
    await select(presets, label);
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: '实验室' }));
  }, { id: 'fixture-new', name: '', apiKey: '' }));

it('uses a local address when switching away from a remote profile and remembers each edited route', () =>
  editor(async (host, onSave) => {
    const url = () => host.querySelector<HTMLInputElement>('[aria-label="API Base URL"]')!;
    const switchTo = (mode: string) => act(() => button(host, mode).click());
    await switchTo('Local Model');
    expect(url().value).toBe('http://127.0.0.1:8080/v1');
    expect(button(host, t.saveProfile).disabled).toBe(true);
    await typeIn(url(), 'http://localhost:2323/model');
    await switchTo(t.customApi);
    expect(url().value).toBe('https://api.openai.com/v1');
    expect(button(host, t.saveProfile).disabled).toBe(false);
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ apiFormat: 'response', apiKey: 'test' }));
    await switchTo(t.deepseekOfficial);
    await switchTo('Local Model');
    expect(url().value).toBe('http://localhost:2323/model');
    await act(() => button(host, 'Remove previous credentials').click());
    await save(host);
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      apiMode: 'local', apiFormat: 'openai', apiKey: '', baseURL: 'http://localhost:2323/model',
    }));
  }, { apiFormat: 'response' }));

it.each([
  ['gpt-6.3-astra', 'response', true, 'max', false],
  ['gpt-6.3-astra', 'openai', false, '', false],
  ['gpt-6-luna', 'response', true, 'none', true],
  ['gpt-6-luna', 'response', false, 'high', true],
  ['gpt-6-luna', 'openai', true, 'none', false],
  ['gpt-5.4', 'response', true, 'none', true],
  ['gpt-5.4', 'response', true, 'high', false],
] as const)('sampling controls mirror %s %s thinking=%s effort=%s', (model, apiFormat, thinkingEnabled, thinkingEffort, active) =>
  editor(async (host, onSave) => {
    const controls = [...host.querySelectorAll<HTMLInputElement>('input[type=range]')];
    expect(controls.map(input => input.disabled)).toEqual([!active, !active]);
    expect(controls.map(input => input.getAttribute('aria-label'))).toEqual([t.temperature, t.topPLabel]);
    expect(host.textContent?.includes('omitted')).toBe(!active);
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.6, topP: 0.8 }));
  }, { model, apiFormat, thinkingEnabled, thinkingEffort, temperature: 0.6, topP: 0.8 }));

it('does not apply official sampling restrictions to third-party profiles with a similar model name', () =>
  editor(async host => {
    expect([...host.querySelectorAll<HTMLInputElement>('input[type=range]')].every(el => !el.disabled)).toBe(true);
    expect([...host.querySelectorAll<HTMLInputElement>('input[type=number]')].every(el => el.checkValidity())).toBe(true);
  }, { model: 'gpt-6.3-astra', apiFormat: 'response', baseURL: 'https://example.invalid/v1' }));

it.each([
  ['https://api.anthropic.com/v1', 'claude-opus-5', true, 4096, 'effort', true, true],
  ['https://api.anthropic.com/v1', 'claude-sonnet-4-6', true, 4096, 'budget', true, false],
  ['https://api.anthropic.com/v1', 'claude-sonnet-4-6', true, 1024, 'limited', false, true],
  ['https://api.anthropic.com/v1', 'claude-sonnet-4-6', false, 4096, 'off', false, true],
  ['https://api.anthropic.com.relay.invalid/v1', 'claude-opus-5', true, 4096, 'budget', true, false],
  ['https://relay.invalid/v1', 'claude-opus-5', false, 4096, 'off', false, false],
] as const)('follows Claude request fields for %s %s thinking=%s limit=%i', (
  baseURL, model, thinkingEnabled, maxTokens, mode, skipTemperature, skipTopP,
) => editor(async (host, onSave) => {
  expect(Boolean(selectWith(host, 'xhigh'))).toBe(mode === 'effort');
  const input = host.querySelector<HTMLInputElement>(`input[title="${t.thinkingBudgetLabel}"]`);
  expect(Boolean(input)).toBe(mode === 'budget');
  if (mode === 'limited') expect(host.textContent).toMatch(/1024/);
  expect([...host.querySelectorAll<HTMLInputElement>('input[type=range]')].map(el => el.disabled))
    .toEqual([skipTemperature, skipTopP]);
  await save(host);
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ temperature: 0.6, topP: 0.8, thinkingBudgetTokens: 2048 }));
}, { baseURL, model, apiFormat: 'claude', thinkingEnabled, maxTokens, temperature: 0.6, topP: 0.8, thinkingBudgetTokens: 2048 }));

it('keeps the typed model when filtering, then lets the user explicitly pick the only match', async () => {
  const data = ['gpt-6-luna', ...Array.from({ length: 12 }, (_, i) => 'choice-' + i)];
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data })));
  try {
    await editor(async (host, onSave) => {
      await act(async () => button(host, t.fetchModels).click());
      const filter = host.querySelector<HTMLInputElement>(`input[placeholder="${t.filterModels}"]`)!;
      const catalog = selectWith(host, 'choice-11');
      expect(catalog.value).toBe('gpt-6-luna');
      await typeIn(filter, 'choice-11');
      expect(catalog.value).toBe('');
      expect(catalog.getAttribute('aria-label')).toBe(t.selectFromModelList);
      await save(host);
      expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt-6-luna' }));
      await select(catalog, 'choice-11');
      await typeIn(filter, '');
      expect(catalog.value).toBe('choice-11');
      await save(host);
      expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'choice-11' }));
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('temporarily clamps the visible thinking budget without overwriting the saved preference', () =>
  editor(async (host, onSave) => {
    const output = host.querySelector<HTMLInputElement>(`input[title="${t.maxTokens}"]`)!;
    const budget = () => host.querySelector<HTMLInputElement>(`input[title="${t.thinkingBudgetLabel}"]`);
    expect(budget()?.value).toBe('2048');
    await typeIn(output, '');
    expect(output.value).toBe('');
    await typeIn(output, '1024');
    expect(budget()).toBeNull();
    await typeIn(output, '1300');
    expect(budget()?.value).toBe('1299');
    expect(budget()?.checkValidity()).toBe(true);
    await typeIn(output, '5000');
    expect(budget()?.value).toBe('2048');
    await save(host);
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ maxTokens: 5000, thinkingBudgetTokens: 2048 }));
  }, { apiFormat: 'claude', baseURL: 'https://relay.invalid/v1', model: 'claude-opus-5', thinkingBudgetTokens: 2048 }));
