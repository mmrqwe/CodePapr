// @vitest-environment jsdom

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hasUnsavedDrafts } from '../hooks/useUnsavedDraft';
import { getTranslation } from '../utils/i18n';
import { MemoryFilePanel } from './MemoryFilePanel';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_method: string, _args: unknown): Promise<unknown> => null),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('../store/internals/memoryTurnPipeline', () => ({ getLastCuratorOutcome: () => undefined }));

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

describe('MemoryFilePanel workspace reads', () => {
  const text = getTranslation('en');
  const firstRevision = '1'.repeat(64);
  const secondRevision = '2'.repeat(64);
  const thirdRevision = '3'.repeat(64);
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    invokeMock.mockReset();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function button(label: string): HTMLButtonElement {
    return [...container.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!;
  }

  async function editDraft(draft: string): Promise<void> {
    const input = container.querySelector('textarea')!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setValue.call(input, draft);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('keeps a same-workspace draft after a failed reload', async () => {
    invokeMock.mockResolvedValueOnce({ content: '# Project A\n- Existing entry', revision: firstRevision })
      .mockRejectedValueOnce(Error('read failed'));
    await act(async () => root.render(<MemoryFilePanel workspacePath="/a" lang="en" />));
    await editDraft('# Project A\n- Unsaved edit');
    expect(button(text.memoryFileSave).disabled).toBe(false);
    await act(async () => button(text.memoryFileReload).click());
    expect(container.querySelector('textarea')?.value).toBe('# Project A\n- Unsaved edit');
    expect(container.textContent).toContain('read failed');
  });

  it('allows cancelling a reload and does not discard the draft or start a read', async () => {
    invokeMock.mockResolvedValueOnce({ content: '# Original', revision: firstRevision })
      .mockResolvedValueOnce({ content: '# External change', revision: secondRevision });
    await act(async () => root.render(<MemoryFilePanel workspacePath="/a" lang="en" />));
    await editDraft('# Unsaved');
    vi.mocked(window.confirm).mockReturnValueOnce(false);
    await act(async () => button(text.memoryFileReload).click());
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('textarea')?.value).toBe('# Unsaved');
    await act(async () => button(text.memoryFileReload).click());
    expect(container.querySelector('textarea')?.value).toBe('# External change');
  });

  it('ignores a superseded StrictMode read that finishes after the user starts editing', async () => {
    let release!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(done => { release = done; }))
      .mockResolvedValueOnce({ content: '# Current', revision: secondRevision });
    await act(async () => root.render(<StrictMode><MemoryFilePanel workspacePath="/a" lang="en" /></StrictMode>));
    await editDraft('# Unsaved');
    await act(async () => release({ content: '# Old', revision: firstRevision }));
    expect(container.querySelector('textarea')?.value).toBe('# Unsaved');
  });

  it('uses the persisted baseline for subsequent saves and preserves edits during an in-flight save', async () => {
    let disk = '# Project A\n- Existing entry\n';
    let revision = firstRevision;
    let writeCount = 0;
    let finishFirstWrite!: () => void;
    const firstWrite = new Promise<void>((resolve) => { finishFirstWrite = resolve; });
    invokeMock.mockImplementation(async (method, args) => {
      if (method === 'read_memory_file') return { content: disk, revision };
      if (writeCount++ === 0) await firstWrite;
      disk = (args as { content: string }).content;
      revision = writeCount === 1 ? secondRevision : thirdRevision;
      return { writtenRevision: revision };
    });
    await act(async () => root.render(<MemoryFilePanel workspacePath="/a" lang="en" />));
    const first = '# Project A\n- First edit';
    const second = `${first}\n- Second edit`;
    expect(hasUnsavedDrafts()).toBe(false);
    await editDraft(first);
    await act(async () => button(text.memoryFileSave).click());
    expect(button(text.memoryFileSave).disabled).toBe(true);
    await editDraft(second);
    await act(async () => finishFirstWrite());
    expect(hasUnsavedDrafts()).toBe(true);
    expect(container.querySelector('textarea')?.value).toBe(second);
    expect(button(text.memoryFileSave).disabled).toBe(false);
    expect(container.textContent).not.toContain(text.memoryFileSaved);

    await act(async () => button(text.memoryFileSave).click());
    const writes = invokeMock.mock.calls.filter(([method]) => method === 'write_text_file');
    expect(writes[0]?.[1]).toMatchObject({ expectedMemory: { revision: firstRevision } });
    expect(writes[1]?.[1]).toMatchObject({
      expectedMemory: { content: `${first}\n`, revision: secondRevision },
      content: `${second}\n`,
    });
    expect(container.querySelector('textarea')?.value).toBe(`${second}\n`);
    expect(hasUnsavedDrafts()).toBe(false);
    expect(button(text.memoryFileSave).disabled).toBe(true);
  });

  it('retains the acknowledged revision when the file changes and returns to the same bytes', async () => {
    let disk = '# Project A\n- Original file\n';
    let revision = firstRevision;
    invokeMock.mockImplementation(async (method, args) => {
      if (method === 'read_memory_file') return { content: disk, revision };
      disk = (args as { content: string }).content;
      // Simulate an intervening A → B → A with the same contents the panel wrote.
      revision = thirdRevision;
      return { writtenRevision: secondRevision };
    });
    await act(async () => root.render(<MemoryFilePanel workspacePath="/revision-race" lang="en" />));
    await editDraft('# Project A\n- First edit');
    await act(async () => button(text.memoryFileSave).click());
    expect(invokeMock.mock.calls.filter(([method]) => method === 'read_memory_file')).toHaveLength(2);

    const newerDraft = '# Project A\n- Unsaved second edit';
    await editDraft(newerDraft);
    await act(async () => button(text.memoryFileSave).click());
    expect(invokeMock.mock.calls.filter(([method]) => method === 'write_text_file')).toHaveLength(1);
    expect(container.textContent).toContain(text.memoryFileConflict);
    expect(container.querySelector('textarea')?.value).toBe(newerDraft);
  });

  it('clears the old workspace content and disables save if the new read fails', async () => {
    invokeMock.mockResolvedValueOnce({ content: '# Project A\n- Private entry', revision: firstRevision })
      .mockRejectedValueOnce(Error('read failed'));
    await act(async () => root.render(<MemoryFilePanel workspacePath="/a" lang="en" />));
    expect(container.querySelector('textarea')?.value).toContain('Private entry');
    await act(async () => root.render(<MemoryFilePanel workspacePath="/b" lang="en" />));
    expect(container.querySelector('textarea')?.value).toBe('');
    expect(container.querySelector('textarea')?.readOnly).toBe(true);
    expect(button(text.memoryFileSave).disabled).toBe(true);
    expect(invokeMock.mock.calls).toEqual([
      ['read_memory_file', { workspacePath: '/a', forEditor: true, withRevision: true }],
      ['read_memory_file', { workspacePath: '/b', forEditor: true, withRevision: true }],
    ]);
  });

  it('recovers and clears an older oversized memory using its full expected baseline', async () => {
    const legacy = `# Project A\n- ${'x'.repeat(64_000)}\n`;
    let disk = legacy;
    invokeMock.mockImplementation(async (method, args) => {
      if (method === 'read_memory_file') {
        if (!(args as { forEditor?: boolean }).forEditor) throw Error('Project memory exceeds 64000 bytes');
        return { content: disk, revision: firstRevision };
      }
      disk = (args as { content: string }).content;
      return { writtenRevision: secondRevision };
    });
    await act(async () => root.render(<MemoryFilePanel workspacePath="/a" lang="en" />));
    await editDraft('');
    expect(button(text.memoryFileSave).disabled).toBe(false);
    await act(async () => button(text.memoryFileSave).click());
    expect(invokeMock).toHaveBeenCalledWith('write_text_file', {
      workspacePath: '/a',
      relativePath: '.CodePapr/MEMORY.md',
      content: '',
      expectedMemory: { content: legacy, revision: firstRevision },
    });
    expect(disk).toBe('');
    expect(button(text.memoryFileSave).disabled).toBe(true);
    expect(container.textContent).toContain('0/120 lines');
  });
});
