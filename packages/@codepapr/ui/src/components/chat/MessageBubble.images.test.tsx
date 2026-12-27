// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IImageContent } from '@codepapr/types';
import { persistChatImage } from '../../utils/chatImageStore';
import { MessageBubble } from './MessageBubble';

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => 'asset://' + path }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('../MonacoTextEditor', () => ({ configureMonacoLanguageServices: vi.fn(), colorizeMarkdownCode: vi.fn() }));

describe('chat image storage and preview feedback', () => {
  let host: HTMLDivElement;
  let root: Root;
  const preview = vi.fn();
  const path = '.CodePapr/chat-images/saved.png';
  const render = (images: IImageContent[]) => act(async () => {
    root.render(<StrictMode>
      <MessageBubble lang="en" workspacePath="/fixture" onPreviewImage={preview}
        msg={{ id: 'm1', role: 'user', timestamp: 5, content: 'Review', images }} />
    </StrictMode>);
  });
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    invoke.mockClear();
    preview.mockClear();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('warns only for the in-memory images left after an incomplete save, keeping their previews usable', async () => {
    const original = { mediaType: 'image/png', data: 'QUFB' };
    invoke.mockResolvedValueOnce({ path });
    const saved = await persistChatImage('/fixture', original);
    await render([saved]);
    expect(host.querySelector('[role=status]')).toBeNull();
    invoke.mockRejectedValueOnce(new Error('disk full'));
    const missing = await persistChatImage('/fixture', { ...original, data: 'QkJC' });
    await render([saved, missing]);
    const warning = host.querySelector('[role=status]');
    expect(warning?.textContent).toMatch(/not saved.*reopen/i);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Image preview 2"]')!.click());
    expect(preview).toHaveBeenCalledWith('data:image/png;base64,QkJC');
    expect(invoke.mock.calls.filter(([cmd]) => cmd === 'save_chat_image')).toHaveLength(2);
    await render([{ ...saved, data: '' }]);
    expect(host.querySelector('[role=status]')).toBeNull();
  });

  it('offers another load after a historical image fails, leaving the other images available', async () => {
    await render([path, path].map(path => ({ path, data: '', mediaType: 'image/png' })));
    const buttons = host.querySelectorAll<HTMLButtonElement>('[aria-label^="Image preview"]');
    const first = buttons[0].querySelector('img')!;
    buttons[0].focus();
    await act(async () => { first.dispatchEvent(new Event('error')); });
    expect(buttons[0].textContent).toMatch(/reload/i);
    expect(buttons[1].querySelector('img')).toBeTruthy();
    await act(async () => buttons[0].click());
    expect(buttons[0].querySelector('img')).not.toBe(first);
    expect(buttons[0].querySelector('img')?.src).toBe('asset:///fixture/' + path);
    expect(document.activeElement).toBe(buttons[0]);
    expect(preview).not.toHaveBeenCalled();
    await act(async () => buttons[0].click());
    expect(preview).toHaveBeenCalledWith('asset:///fixture/' + path);
  });
});
