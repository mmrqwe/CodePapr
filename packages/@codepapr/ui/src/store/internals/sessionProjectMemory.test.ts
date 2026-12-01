import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMemorySectionForPrompt } from '../../utils/memoryFile';
import { createAppProjectMemoryReader, createSessionProjectMemoryReader, resetSessionProjectMemory } from './sessionProjectMemory';

vi.mock('../../utils/memoryFile', () => ({ loadMemorySectionForPrompt: vi.fn() }));

const load = vi.mocked(loadMemorySectionForPrompt);

describe('session project memory', () => {
  beforeEach(() => {
    load.mockReset();
    resetSessionProjectMemory();
  });

  it('retains a complete read only for the same workspace and session on transient failure', async () => {
    const read = createSessionProjectMemoryReader('/first', 'same-id');
    load.mockResolvedValueOnce('first project fact').mockRejectedValue(new Error('I/O unavailable'));
    await expect(read()).resolves.toBe('first project fact');
    await expect(read()).resolves.toBe('first project fact');
    await expect(createSessionProjectMemoryReader('/first', 'other-id')()).resolves.toBeUndefined();
    await expect(createSessionProjectMemoryReader('/other', 'same-id')()).resolves.toBeUndefined();
  });

  it('clears an old runtime snapshot when the file is confirmed absent or empty', async () => {
    const read = createSessionProjectMemoryReader('/first', 'same-id', 'prior epoch memory');
    load.mockRejectedValueOnce(new Error('I/O unavailable')).mockResolvedValueOnce(null)
      .mockRejectedValue(new Error('I/O unavailable'));
    await expect(read()).resolves.toBe('prior epoch memory');
    await expect(read()).resolves.toBeUndefined();
    await expect(read()).resolves.toBeUndefined();
  });

  it('discards completed reads from an old workspace lifetime', async () => {
    let finishOldRead!: (content: string) => void;
    load.mockImplementationOnce(() => new Promise((resolve) => { finishOldRead = resolve; }));
    const readOld = createSessionProjectMemoryReader('/shared-name', 'same-id', 'old runtime');
    const pending = readOld();
    resetSessionProjectMemory();
    finishOldRead('old project fact');
    await expect(pending).resolves.toBeUndefined();
    await expect(readOld()).resolves.toBeUndefined();
    load.mockRejectedValueOnce(new Error('I/O unavailable'));
    await expect(createSessionProjectMemoryReader('/shared-name', 'same-id')()).resolves.toBeUndefined();
  });

  it('preserves a newer confirmed removal when an older read finishes late', async () => {
    let finishOldRead!: (content: string) => void;
    load.mockImplementationOnce(() => new Promise((resolve) => { finishOldRead = resolve; })).mockResolvedValueOnce(null);
    const read = createSessionProjectMemoryReader('/first', 'same-id');
    const pending = read();
    await expect(read()).resolves.toBeUndefined();
    finishOldRead('outdated');
    await expect(pending).resolves.toBeUndefined();
  });

  it('scopes an App fallback to the same App and workspace lifetime', async () => {
    const workspace = '/first';
    const readApp = createAppProjectMemoryReader(workspace, 'same-id');
    load.mockResolvedValueOnce('Chat only fallback').mockRejectedValueOnce(new Error('I/O unavailable'));
    await expect(createSessionProjectMemoryReader(workspace, 'same-id')()).resolves.toBe('Chat only fallback');
    await expect(readApp()).resolves.toBeUndefined();
    load.mockResolvedValueOnce('App fallback').mockRejectedValue(new Error('I/O unavailable'));
    await expect(readApp()).resolves.toBe('App fallback');
    await expect(createAppProjectMemoryReader(workspace, 'other-app')()).resolves.toBeUndefined();
    await expect(createAppProjectMemoryReader('/other', 'same-id')()).resolves.toBeUndefined();
    resetSessionProjectMemory();
    await expect(createAppProjectMemoryReader(workspace, 'same-id')()).resolves.toBeUndefined();
  });
});
