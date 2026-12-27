// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ModelProfile } from '../../store/internals/types';
import { getTranslation } from '../../utils/i18n';
import { ProfileEditorModal } from './ProfileEditorModal';
import { hasUnsavedDrafts } from '../../hooks/useUnsavedDraft';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

it('uses live header edits and requires a decision before moving credentials to a different endpoint', async () => {
  const profile: ModelProfile = {
    id: 'p1', name: 'Tenant', apiMode: 'custom', apiFormat: 'openai', model: 'sample', maxTokens: 4096,
    baseURL: 'https://first.test/v1', apiKey: 'one', extraHeaders: { 'X-Tenant': 'team-1' },
  };
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: ['sample'] }));
  vi.stubGlobal('fetch', fetchMock);
  const onSave = vi.fn();
  const t = getTranslation('en');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (current: ModelProfile) => act(async () => root.render(<ProfileEditorModal
    profile={current} isOpen onSave={onSave} onClose={() => {}} t={t} currentLang="en"
  />));
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const edit = (from: string, to: string) => act(() => {
    const input = [...container.querySelectorAll('input')].find((field) => field.value === from)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, to);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const lastHeaders = () => fetchMock.mock.calls.at(-1)?.[1]?.headers;
  try {
    await render(profile);
    await click(t.fetchModels);
    expect(hasUnsavedDrafts()).toBe(false);
    expect(lastHeaders()).toMatchObject({ 'X-Tenant': 'team-1' });
    await edit('team-1', 'edited');
    expect(hasUnsavedDrafts()).toBe(true);
    await edit('edited', 'team-1');
    expect(hasUnsavedDrafts()).toBe(false);
    await edit('team-1', 'edited');
    await click(t.fetchModels);
    expect(lastHeaders()).toMatchObject({ 'X-Tenant': 'edited' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const other = 'https://other.test/v1';
    await edit(profile.baseURL, other);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('API address changed');
    expect(button(t.fetchModels).disabled).toBe(true);
    expect(button(t.saveProfile).disabled).toBe(true);
    await click(t.testProfileConnection);
    await click(t.fetchModels);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await edit(other, profile.baseURL + '/');
    expect(button(t.saveProfile).disabled).toBe(false);
    await edit(profile.baseURL + '/', other);
    await click('Use at this address');
    await click(t.fetchModels);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(other + '/models');
    expect(lastHeaders()).toMatchObject({ Authorization: 'Bearer one', 'X-Tenant': 'edited' });
    await click(t.saveProfile);
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      baseURL: other, apiKey: 'one', extraHeaders: { 'X-Tenant': 'edited' },
    }));

    await edit(other, profile.baseURL);
    await edit('one', 'replacement');
    expect(button(t.saveProfile).disabled).toBe(true);
    await click('Remove previous credentials');
    await click(t.fetchModels);
    expect(lastHeaders()).toEqual({ Accept: 'application/json', Authorization: 'Bearer replacement' });
    await click(t.saveProfile);
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ apiKey: 'replacement', extraHeaders: undefined }));

    await render({ ...profile, id: 'p2', apiKey: 'two', extraHeaders: { 'X-Other': 'second' } });
    expect(hasUnsavedDrafts()).toBe(false);
    await click(t.fetchModels);
    expect(lastHeaders()).toEqual({ Accept: 'application/json', Authorization: 'Bearer two', 'X-Other': 'second' });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('validates, tests and saves custom request body fields in the model editor', async () => {
  const profile: ModelProfile = {
    id: 'primary',
    name: 'Relay',
    apiMode: 'custom',
    apiFormat: 'openai',
    baseURL: 'https://relay.example.com/v1',
    apiKey: 'test-key',
    model: 'gpt-5.6-luna',
    maxTokens: 4096,
  };
  const fetchMock = vi.fn().mockResolvedValue(Response.json({
    id: 'chat',
    choices: [{ message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  const onSave = vi.fn();
  const t = getTranslation('en');
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(<ProfileEditorModal
        profile={profile}
        isOpen
        onSave={onSave}
        onClose={() => {}}
        t={t}
        currentLang="en"
      />);
    });

    const textarea = container.querySelector('textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const button = (label: string) =>
      [...container.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label)!;
    const enterJson = (text: string) => act(() => {
      setValue.call(textarea, text);
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await enterJson('{"stream": false}');
    expect(hasUnsavedDrafts()).toBe(true);
    expect(button(t.saveProfile).disabled).toBe(true);
    expect(textarea.getAttribute('aria-invalid')).toBe('true');

    const overrides = { max_tokens: null, max_completion_tokens: 2048 };
    await enterJson(JSON.stringify(overrides));
    expect(button(t.saveProfile).disabled).toBe(false);
    await act(async () => button(t.testProfileConnection).click());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.max_completion_tokens).toBe(2048);
    expect(body).not.toHaveProperty('max_tokens');
    await act(async () => button(t.saveProfile).click());
    expect(onSave).toHaveBeenCalledWith({ ...profile, requestBodyOverrides: overrides });
    expect(container.textContent).toContain(t.llmTestSuccess);
    await enterJson('{"max_completion_tokens": 4096}');
    expect(container.textContent).not.toContain(t.llmTestSuccess);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
