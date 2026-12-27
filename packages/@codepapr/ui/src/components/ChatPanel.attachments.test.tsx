// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings, useAgentStore } from '../store/agentStore';
import { useToastStore } from '../store/toastStore';
import { ChatPanel } from './ChatPanel';
import { collectDataTransferFiles, MAX_PENDING_FILES, MAX_PENDING_IMAGES } from './chat/utils';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null), convertFileSrc: (s: string) => s }));
vi.mock('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
vi.mock('./MonacoTextEditor', () => ({ configureMonacoLanguageServices: vi.fn(), colorizeMarkdownCode: vi.fn() }));

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jAFsAAAAASUVORK5CYII=';

function mockImages(data: (file: File) => string, decode = vi.fn(async (_url: string) => {})) {
  vi.stubGlobal('FileReader', class {
    result = '';
    onload?: () => void;
    readAsDataURL(file: File) { this.result = data(file); this.onload?.(); }
  });
  vi.stubGlobal('Image', class {
    src = '';
    decode() { return decode(this.src); }
    removeAttribute() { this.src = ''; }
  });
  return decode;
}

function textFile(name: string, text: () => Promise<string>) {
  const file = new File(['abc'], name, { type: 'text/plain', lastModified: 1 });
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(await text()).buffer });
  return file;
}

describe('composer attachments', () => {
  let container: HTMLDivElement;
  let root: Root;
  let input: HTMLTextAreaElement;
  const send = vi.fn(async () => true);
  const state = () => useAgentStore.getState()._sessionInputState.a;

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => setTimeout(fn, 0));
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
    send.mockClear();
    useToastStore.getState().clearToasts();
    useAgentStore.setState({
      workspacePath: '/fixture/test-attachments',
      settings: normalizeSettings({ lang: 'en', apiKey: 'fixture' }),
      sessions: ['a', 'b'].map((id) => ({ id, name: id, provider: 'deepseek', model: 'fixture', createdAt: 1, updatedAt: 1 })),
      activeSessionId: 'a', messages: [], sessionMessages: { a: [], b: [] },
      _sessionInputState: {
        a: { mode: 'agent', draft: 'See attached', files: [], images: [] },
        b: { mode: 'agent', draft: 'Second', files: [], images: [] },
      },
      sessionMessagesLoading: false, queuedMessages: {}, loadingSessionId: null, isLoading: false, sendMessage: send,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root.render(<ChatPanel />); });
    input = container.querySelector('textarea')!;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function paste(...files: File[]) {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files, items: [] } });
    input.dispatchEvent(event);
  }

  function enter() {
    input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  }

  it('does not submit while a selected file is still being read, even in the same event turn', async () => {
    let finish!: (value: string) => void;
    const data = new Promise<string>((resolve) => { finish = resolve; });
    await act(async () => { paste(textFile('slow.ts', () => data)); enter(); });
    const early = send.mock.calls.length;
    const busy = container.querySelector('button[aria-label="Send"]')?.hasAttribute('disabled');
    await act(async () => { finish('hello'); });
    expect(early).toBe(0);
    expect(busy).toBe(true);
    expect(state().files[0].name).toBe('slow.ts');
    await act(async () => enter());
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'See attached\n\n--- slow.ts ---\nhello', 'See attached', 'agent', undefined, [{ name: 'slow.ts', size: 3 }],
    );
  });

  it('keeps selection order across delayed reads and only blocks the owning draft', async () => {
    let finish!: (value: string) => void;
    const data = new Promise<string>((resolve) => { finish = resolve; });
    await act(async () => {
      paste(textFile('first.ts', () => data));
      paste(textFile('second.ts', async () => 'second'));
    });
    await act(async () => { useAgentStore.setState({ activeSessionId: 'b' }); });
    await act(async () => enter());
    await act(async () => { finish('first'); });
    expect(send).toHaveBeenCalledExactlyOnceWith('Second', 'Second', 'agent', undefined);
    expect(state().files.map((f) => f.content)).toEqual(['first', 'second']);
  });

  it('cancels all outstanding reads, stops image decoding and ignores a late result', async () => {
    let complete!: () => void;
    const abort = vi.fn();
    vi.stubGlobal('FileReader', class {
      abort = abort;
      onload?: () => void;
      readAsDataURL() { complete = () => this.onload?.(); }
    });
    const queued = vi.fn(async () => 'queued');
    let finish!: (value: string) => void;
    await act(async () => {
      paste(textFile('slow.ts', () => new Promise((resolve) => { finish = resolve; })),
        new File(['a'], 'slow.png', { type: 'image/png' }));
      paste(textFile('queued.ts', queued));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-cancel-attachments]')?.click());
    await act(async () => { finish('late'); complete(); });
    expect(abort).toHaveBeenCalledOnce();
    expect(queued).not.toHaveBeenCalled();
    await act(async () => paste(textFile('now.ts', async () => 'now')));
    expect(state().files.map((file) => file.content)).toEqual(['now']);
    expect(state().images).toHaveLength(0);
    expect(useToastStore.getState().toasts).toHaveLength(0);
    await act(async () => enter());
    expect(send).toHaveBeenCalledOnce();
  });

  it('times out a stalled selection without unlocking a later selection prematurely', async () => {
    vi.useFakeTimers();
    let first!: (value: string) => void;
    let second!: (value: string) => void;
    await act(async () => paste(textFile('slow.ts', () => new Promise((resolve) => { first = resolve; }))));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    const warning = useToastStore.getState().toasts[0]?.message;
    const wasBusy = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.disabled;
    await act(async () => paste(textFile('current.ts', () => new Promise((resolve) => { second = resolve; }))));
    await act(async () => { first('late'); });
    await act(async () => enter());
    await act(async () => { second('current'); });
    expect(wasBusy).toBe(false);
    expect(warning).toMatch(/timed out/i);
    expect(send).not.toHaveBeenCalled();
    expect(state().files.map((file) => file.content)).toEqual(['current']);
  });

  it('allows the file picker and sends metadata and text into the same-session queue', async () => {
    await act(async () => useAgentStore.setState({ isLoading: true, loadingSessionId: 'a' }));
    const picker = container.querySelector<HTMLButtonElement>('button[title="Attach files or images"]')!;
    expect(picker.disabled).toBe(false);
    const files = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(files, 'files', { value: [textFile('next.ts', async () => 'next')] });
    await act(async () => { files.dispatchEvent(new Event('change', { bubbles: true })); });
    await act(async () => enter());
    expect(send).not.toHaveBeenCalled();
    expect(useAgentStore.getState().queuedMessages.a).toEqual([expect.objectContaining({
      displayText: 'See attached', attachedFiles: [{ name: 'next.ts', size: 3 }],
    })]);
    expect(JSON.stringify(useAgentStore.getState().queuedMessages.a)).toContain('--- next.ts ---');
    expect(state().files).toHaveLength(0);
  });

  it('restores an edited queue entry including its files without losing the next input', async () => {
    await act(async () => useAgentStore.setState({ isLoading: true, loadingSessionId: 'a' }));
    await act(async () => paste(textFile('next.ts', async () => 'original text')));
    await act(async () => enter());
    await act(async () => useAgentStore.getState().setSessionInputState('a', { ...state(), draft: 'Later question' }));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-edit-queued]')!.click());
    expect(document.activeElement).toBe(input);
    expect(state().files[0]?.content).toBe('original text');
    expect(input.value).toBe('See attached');
    expect(useAgentStore.getState().queuedMessages.a).toBeUndefined();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click());
    expect(input.value).toBe('Later question');
    expect(state().files).toHaveLength(0);
  });

  it('lets the user stop with a draft and resume an earlier queued message independently', async () => {
    await act(async () => useAgentStore.setState({ isLoading: true, loadingSessionId: 'a' }));
    await act(async () => enter());
    await act(async () => useAgentStore.getState().setSessionInputState('a', { ...state(), draft: 'Not ready yet' }));
    const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop current turn"]');
    expect(stop).toBeTruthy();
    await act(async () => stop!.click());
    expect(useAgentStore.getState().isLoading).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe('Not ready yet');
    const resume = container.querySelector<HTMLButtonElement>('[data-resume-queue]')!;
    expect(resume.textContent).toBe('Resume');
    await act(async () => resume.click());
    expect(send).toHaveBeenCalledExactlyOnceWith('See attached', 'See attached', 'agent', undefined, undefined);
    expect(input.value).toBe('Not ready yet');
  });

  it('keeps local slash commands separate from files waiting for the next prompt', async () => {
    await act(async () => paste(textFile('notes.txt', async () => 'still needed')));
    await act(async () => useAgentStore.getState().setSessionInputState('a', { ...state(), draft: '/help' }));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(send).toHaveBeenCalledExactlyOnceWith('/help', '/help', 'agent', undefined);
    expect(state().files[0]?.content).toBe('still needed');
    expect(state().draft).toBe('');
  });

  it('keeps warning text bounded and treats filename replacement sequences literally', async () => {
    await act(async () => paste(...Array.from({ length: 160 }, (_, i) =>
      textFile('bad-$&-' + i + '.ts', async () => '\0binary'))));
    const message = useToastStore.getState().toasts[0].message;
    expect(message).toContain('bad-$&-0.ts');
    expect(message).toContain('+155');
    expect(message.length).toBeLessThan(250);
  });

  it('does not expose filenames from a closed workspace when a reused session ID is active', async () => {
    let finish!: (value: string) => void;
    await act(async () => paste(textFile('private.ts', () => new Promise((resolve) => { finish = resolve; }))));
    const saved = useAgentStore.getState();
    await act(async () => {
      saved.closeWorkspace();
      useAgentStore.setState(saved);
    });
    await act(async () => { finish('\0binary'); });
    expect(useToastStore.getState().toasts.map((item) => item.message).join(' ')).not.toContain('private.ts');
  });

  async function startFirstDraft() {
    await act(async () => useAgentStore.setState({
      sessions: [], activeSessionId: null, _sessionInputState: {}, sessionMessages: {}, workspacePath: '',
    }));
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(input, 'First draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  async function remount() {
    await act(async () => root.render(null));
    await act(async () => root.render(<ChatPanel />));
    input = container.querySelector('textarea')!;
  }

  it('keeps an unassigned draft when the chat tab remounts and moves it to the first new session once', async () => {
    await startFirstDraft();
    await remount();
    expect(useAgentStore.getState().activeSessionId).toBeNull();
    expect(input.value).toBe('First draft');
    await act(async () => useAgentStore.getState().newSession());
    const first = useAgentStore.getState().activeSessionId!;
    expect(input.value).toBe('First draft');
    await act(async () => useAgentStore.getState().newSession());
    expect(input.value).toBe('');
    expect(useAgentStore.getState()._sessionInputState[first].draft).toBe('First draft');
  });

  it('continues a first attachment read across a chat remount while keeping Send blocked', async () => {
    await startFirstDraft();
    let finish!: (value: string) => void;
    await act(async () => paste(textFile('first.ts', () => new Promise((resolve) => { finish = resolve; }))));
    await remount();
    await act(async () => enter());
    await act(async () => { finish('included'); });
    expect(send).not.toHaveBeenCalled();
    await act(async () => enter());
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'First draft\n\n--- first.ts ---\nincluded', 'First draft', 'agent', undefined, [{ name: 'first.ts', size: 3 }],
    );
  });

  it('discards pending reads when a session is removed, even after a fast restore', async () => {
    let finish!: (value: string) => void;
    const saved = useAgentStore.getState();
    await act(async () => paste(textFile('private.ts', () => new Promise((resolve) => { finish = resolve; }))));
    await act(async () => {
      useAgentStore.setState({ activeSessionId: 'b', sessions: saved.sessions.slice(1) });
      useAgentStore.setState(saved);
    });
    await act(async () => { finish('late'); });
    expect(state().files).toHaveLength(0);
  });

  it('keeps equal-metadata files distinct while merging duplicate clipboard representations', () => {
    const first = textFile('index.ts', async () => 'abc');
    const second = textFile('index.ts', async () => 'xyz');
    const result = collectDataTransferFiles({
      files: [first, second], items: [first, second].map((file) => ({ kind: 'file', getAsFile: () => file })),
    } as unknown as DataTransfer);
    expect(result).toHaveLength(2);
    expect(result[1]).toBe(second);
  });

  it('avoids reading the oldest files that would be dropped, yet fills gaps left by failures', async () => {
    const read = vi.fn(async () => 'valid');
    const failed = textFile('bad', async () => { throw new Error('missing'); });
    await act(async () => {
      paste(...Array.from({ length: 200 }, (_, i) => textFile(String(i), read)), failed);
    });
    expect(state().files).toHaveLength(MAX_PENDING_FILES);
    expect(state().files[0].name).toBe('180');
    expect(read).toHaveBeenCalledTimes(MAX_PENDING_FILES);
  });

  it('drops unreadable images and renamed PDFs before submit, using the actual image type for previews and sending', async () => {
    const broken = 'iVBORw0KGgoAAAANSUhEUg==';
    const pdf = '%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF';
    const decode = mockImages((file) => {
      const payload = file.name === 'broken.png' ? broken : file.name === 'report.jpg' ? btoa(pdf) : png;
      return 'data:' + file.type + ';base64,' + payload;
    }, vi.fn(async (url: string) => {
      if (url.endsWith(broken)) throw new Error('Invalid image');
    }));
    const files = [
      new File(['x'], 'image.jpg', { type: 'image/jpeg' }),
      new File(['x'], 'report.jpg', { type: 'image/jpeg' }),
      new File(['x'], 'broken.png', { type: 'image/png' }),
      textFile('renamed.txt', async () => pdf),
      textFile('code.txt', async () => 'source'),
    ];
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files, items: [] } });
    await act(async () => { input.dispatchEvent(drop); });
    expect(drop.defaultPrevented).toBe(true);
    expect(state().images).toHaveLength(1);
    expect(state().images[0]).toMatchObject({ mediaType: 'image/png', data: png, dataUri: 'data:image/png;base64,' + png });
    expect(state().files.map(f => f.name)).toEqual(['code.txt']);
    expect(decode).toHaveBeenCalledTimes(2);
    const warnings = useToastStore.getState().toasts.map(t => t.message).join('\n');
    expect(warnings).toContain('Skipped 2');
    expect(warnings).toContain('renamed.txt');
    await act(async () => enter());
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'See attached\n\n--- code.txt ---\nsource', 'See attached', 'agent',
      [{ mediaType: 'image/png', data: png }], [{ name: 'code.txt', size: 3 }],
    );
  });

  it('keeps Send locked during image validation, including cancellation and late decode', async () => {
    let finish!: () => void;
    mockImages(() => 'data:application/octet-stream;base64,' + png,
      vi.fn(() => new Promise<void>(resolve => { finish = resolve; })));
    await act(async () => paste(new File(['x'], 'shot.png')));
    await act(async () => enter());
    expect(send).not.toHaveBeenCalled();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-cancel-attachments]')?.click());
    await act(async () => finish());
    expect(state().images).toHaveLength(0);
    await act(async () => enter());
    expect(send).toHaveBeenCalledExactlyOnceWith('See attached', 'See attached', 'agent', undefined);
  });

  it('limits image decoding to the retained previews', async () => {
    const read = vi.fn(() => 'data:application/octet-stream;base64,' + png);
    const decode = mockImages(read);
    await act(async () => {
      paste(...Array.from({ length: 90 }, (_, i) => new File(['a'], i + '.png', { type: 'image/png' })));
    });
    expect(state().images).toHaveLength(MAX_PENDING_IMAGES);
    expect(read).toHaveBeenCalledTimes(MAX_PENDING_IMAGES);
    expect(decode).toHaveBeenCalledTimes(MAX_PENDING_IMAGES);
    expect(decode).toHaveBeenCalledWith('data:image/png;base64,' + png);
  });

  it('keeps refused attachments separate from the next draft and lets the user retrieve both', async () => {
    let fail!: () => void;
    send.mockImplementationOnce(() => new Promise<boolean>((resolve) => { fail = () => resolve(false); }));
    await act(async () => paste(textFile('earlier.ts', async () => 'original')));
    await act(async () => enter());
    await act(async () => useAgentStore.getState().setSessionInputState('a', { ...state(), draft: 'Another question' }));
    await act(async () => fail());
    expect(state().files).toHaveLength(0);
    expect(input.value).toBe('Another question');
    const restore = () => container.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click();
    await act(async () => restore());
    expect(input.value).toBe('See attached');
    expect(state().files[0].name).toBe('earlier.ts');
    await act(async () => restore());
    expect(input.value).toBe('Another question');
    expect(state().files).toHaveLength(0);
  });

  async function startRejectedTurn() {
    let reject!: () => void;
    send.mockImplementationOnce(() => new Promise<boolean>(resolve => { reject = () => resolve(false); }));
    await act(async () => { enter(); enter(); });
    expect(send).toHaveBeenCalledOnce();
    return reject;
  }

  async function startNextRead() {
    let resolve!: (text: string) => void;
    await act(async () => paste(textFile('new.ts', () => new Promise(done => { resolve = done; }))));
    return resolve;
  }

  it('does not evict a refused attachment at the cap if a newer file is still being read', async () => {
    const originals = Array.from({ length: MAX_PENDING_FILES }, (_, i) => textFile(i + '.ts', async () => String(i)));
    await act(async () => paste(...originals));
    const reject = await startRejectedTurn();
    const finish = await startNextRead();
    await act(async () => reject());
    const blocked = container.querySelector<HTMLButtonElement>('[data-restore-draft]')?.disabled;
    await act(async () => { enter(); finish('next'); });
    expect(state().files.map(file => file.name)).toEqual(['new.ts']);
    expect(blocked).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(input.value).toBe('');
    const restore = () => container.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click();
    await act(async () => restore());
    expect(input.value).toBe('See attached');
    expect(state().files.map(file => file.name)).toEqual(originals.map(file => file.name));
    await act(async () => restore());
    expect(state().files.map(file => file.content)).toEqual(['next']);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Discard this draft"]')!.click());
    await act(async () => enter());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('--- new.ts ---\nnext', 'new.ts', 'agent', undefined, [{ name: 'new.ts', size: 3 }]);
  });

  it('keeps a refused first message recoverable when the new session’s next attachment fails', async () => {
    await startFirstDraft();
    const reject = await startRejectedTurn();
    const finish = await startNextRead();
    await act(async () => reject());
    await act(async () => finish('\0unreadable'));
    expect(input.value).toBe('');
    expect(useToastStore.getState().toasts.some(item => item.message.includes('new.ts'))).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-restore-draft]')!.click());
    expect(input.value).toBe('First draft');
    await act(async () => enter());
    expect(send).toHaveBeenLastCalledWith('First draft', 'First draft', 'agent', undefined);
  });

  it('does not defer a failed submission for imports in another session', async () => {
    const reject = await startRejectedTurn();
    await act(async () => useAgentStore.setState({ activeSessionId: 'b' }));
    const finish = await startNextRead();
    await act(async () => reject());
    await act(async () => finish('other'));
    expect(input.value).toBe('Second');
    expect(state().draft).toBe('See attached');
    expect(state().unsent).toBeUndefined();
    expect(state().files).toHaveLength(0);
    expect(useAgentStore.getState()._sessionInputState.b.files[0]?.content).toBe('other');
  });

  it('drops a pending import and refused turn after a project is closed, even if the session ID is reused', async () => {
    const reject = await startRejectedTurn();
    const finish = await startNextRead();
    const saved = useAgentStore.getState();
    await act(async () => {
      saved.closeWorkspace();
      useAgentStore.setState({ ...saved, workspacePath: '/fixture/next' });
    });
    await act(async () => { finish('old project'); reject(); });
    expect(input.value).toBe('');
    expect(state().unsent).toBeUndefined();
    expect(state().files).toHaveLength(0);
  });
});
