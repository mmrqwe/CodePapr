// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentMediaResults } from './AgentMediaResults';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke, convertFileSrc: (path: string) => path }));

describe('generated speech in chat history', () => {
  let host: HTMLDivElement;
  let root: Root;
  const path = (id: string) => '.CodePapr/agent-media/' + id.repeat(32) + '.mp3';
  const speech = (data: string) => ({ mediaType: 'audio/mpeg', data });
  const render = (id = 'a', workspacePath = '/one') => act(async () => root.render(
    <StrictMode><AgentMediaResults workspacePath={workspacePath} lang="en" tools={[{
      id: 'same-tool', name: 'media', status: 'success', arguments: {},
      output: JSON.stringify({ kind: 'speech', path: path(id) }),
    }]} /></StrictMode>,
  ));
  const load = () => act(async () => host.querySelector('button')!.click());

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    invoke.mockReset();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it('offers retry on IPC and decoder failures, using the newly read audio', async () => {
    invoke.mockRejectedValueOnce(new Error('missing')).mockResolvedValueOnce(speech('QUFB')).mockResolvedValueOnce(speech('QkJC'));
    await render();
    await load();
    expect(host.textContent).toContain('Audio could not be loaded');
    await load();
    expect(host.querySelector('audio')?.src).toBe('data:audio/mpeg;base64,QUFB');
    await act(async () => { host.querySelector('audio')!.dispatchEvent(new Event('error')); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Audio could not be loaded');
    expect(host.querySelector('button')?.disabled).toBe(false);
    await load();
    expect(host.querySelector('audio')?.src).toBe('data:audio/mpeg;base64,QkJC');
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it('keeps keyboard access to playback and retry but does not steal focus during an async load', async () => {
    let finish!: () => void;
    invoke.mockResolvedValueOnce(speech('QUFB')).mockImplementationOnce(() =>
      new Promise(resolve => { finish = () => resolve(speech('QkJC')); }));
    await render();
    host.querySelector('button')!.focus();
    await load();
    const audio = host.querySelector('audio')!;
    expect(document.activeElement).toBe(audio);
    await act(async () => { audio.dispatchEvent(new Event('error')); });
    expect(document.activeElement).toBe(host.querySelector('button'));
    await load();
    host.tabIndex = -1;
    host.focus();
    await act(async () => finish());
    expect(host.querySelector('audio')?.src).toBe('data:audio/mpeg;base64,QkJC');
    expect(document.activeElement).toBe(host);
  });

  it('drops a late load when the tool ID is reused with another result and stops the old player on project change', async () => {
    let publish!: (value: ReturnType<typeof speech>) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { publish = resolve; })).mockResolvedValue(speech('QkJC'));
    await render();
    await load();
    await render('b');
    await act(async () => publish(speech('QUFB')));
    expect(host.querySelector('audio')).toBeNull();
    await load();
    expect(invoke).toHaveBeenLastCalledWith('read_agent_audio', { workspacePath: '/one', relativePath: path('b') });
    const audio = host.querySelector('audio')!;
    Object.defineProperty(audio, 'paused', { value: false });
    audio.pause = vi.fn();
    await render('b', '/two');
    expect(audio.pause).toHaveBeenCalledOnce();
    expect(host.querySelector('audio')).toBeNull();
  });
});
