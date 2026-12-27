// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { ChatPanel } from './ChatPanel';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./MonacoTextEditor', () => ({ configureMonacoLanguageServices: vi.fn(), colorizeMarkdownCode: vi.fn() }));

describe('composer keyboard and completions', () => {
  let root: Root;
  let container: HTMLDivElement;
  let input: HTMLTextAreaElement;
  const send = vi.fn(async () => true);
  const menu = () => container.querySelector('[role="listbox"]');
  const activeOption = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '');

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    Element.prototype.scrollIntoView = vi.fn();
    send.mockClear();
    useAgentStore.setState({
      ...useAgentStore.getInitialState(), workspacePath: '/fixture/typing',
      settings: normalizeSettings({ lang: 'en', apiKey: 'fixture' }),
      sessions: [{ id: 'a', name: 'a', provider: 'deepseek', model: 'demo', createdAt: 1, updatedAt: 1 }],
      activeSessionId: 'a', messages: [], sessionMessages: { a: [] },
      _agentDefinitions: ['explore', 'review'].map((name) => ({ name, mode: 'subagent', prompt: name, description: name })),
      _skillDefinitions: [], sendMessage: send,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root.render(<ChatPanel />); });
    input = container.querySelector('textarea')!;
    input.focus();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function type(text: string, cursor = text.length) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
      input.setSelectionRange(cursor, cursor);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function press(key: string, options?: KeyboardEventInit) {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
    await act(async () => { input.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  it.each(['/help', '/he', '@ex'])('leaves Shift+Enter and Shift+Tab to the editor for %s', async (text) => {
    await type(text);
    expect(await press('Enter', { shiftKey: true })).toBe(false);
    expect(await press('Tab', { shiftKey: true })).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe(text);
  });

  it('never traps keys when no mention matches', async () => {
    await type('please ask @unlisted');
    expect(await press('ArrowUp')).toBe(false);
    expect(await press('Tab')).toBe(false);
    await press('Enter');
    expect(send).toHaveBeenCalledExactlyOnceWith('please ask @unlisted', 'please ask @unlisted', 'agent', undefined);
  });

  it('navigates with a visible active option, inserts by Tab, and preserves text to the right', async () => {
    await type('ask @ please', 5);
    expect(menu()?.id).toBe(input.getAttribute('aria-controls'));
    expect(activeOption()?.textContent).toContain('explore');
    await press('ArrowDown');
    expect(activeOption()?.textContent).toContain('review');
    expect(await press('Tab')).toBe(true);
    expect(input.value).toBe('ask @review please');
    expect(input.selectionStart).toBe('ask @review '.length);
    expect(document.activeElement).toBe(input);
    expect(menu()).toBeNull();
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
  });

  it('dismisses suggestions on cursor movement without deleting a suffix', async () => {
    await type('ask @ex');
    input.setSelectionRange(1, 1);
    await act(async () => { document.dispatchEvent(new Event('selectionchange')); });
    expect(await press('Tab')).toBe(false);
    expect(input.value).toBe('ask @ex');
    expect(menu()).toBeNull();
  });

  it('keeps IME confirmation and held Enter from choosing a suggestion or sending', async () => {
    await type('/he');
    await act(async () => { input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    expect(await press('Enter', { isComposing: true })).toBe(false);
    await act(async () => { input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(await press('Enter', { repeat: true })).toBe(true);
    expect(input.value).toBe('/he');
    expect(send).not.toHaveBeenCalled();
    await press('Escape');
    expect(menu()).toBeNull();
  });

  it('keeps focus on the textarea after pointer completion of a slash command', async () => {
    await type('/he');
    const option = activeOption()!;
    await act(async () => { option.click(); });
    expect(input.value).toBe('/help ');
    expect(document.activeElement).toBe(input);
    expect(menu()).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });
});
