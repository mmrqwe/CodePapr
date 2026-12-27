import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { createPreviewFileCache } from './previewFileCache';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('distinguishes a stale search match from a valid empty last line in a cached file', async () => {
  const cache = createPreviewFileCache('/fixture', 1);
  const read = vi.mocked(invoke).mockReset();
  const path = 'notes.txt';
  const location = { path, line: 2, column: 1 };
  const search = { ...location, columnEncoding: 'codepoint' as const };
  read.mockResolvedValueOnce({ content: 'header\r\n' });
  await cache.read(path, true);
  expect(cache.get(path, location)?.missingTarget).toBeFalsy();
  expect(cache.get(path, search)?.missingTarget).toBe(true);
  expect((await cache.readSelected(path, { ...location, line: 3 })).missingTarget).toBe(true);
  expect(read).toHaveBeenCalledOnce();
  cache.invalidate(path);
  read.mockResolvedValueOnce({ content: 'header\r\n🚀x' });
  expect((await cache.readSelected(path, search)).missingTarget).toBeFalsy();
  expect(cache.get(path, { ...search, column: 2 })?.missingTarget).toBeFalsy();
  expect(cache.get(path, { ...search, column: 3 })?.missingTarget).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
});

it('does not keep a stale cached head or confuse an empty document with a truncated preview', async () => {
  const cache = createPreviewFileCache('/fixture', 2);
  const read = vi.mocked(invoke).mockReset();
  const location = { path: 'empty.md', line: 1, column: 1 };
  read.mockResolvedValueOnce({ content: '', truncatedByBytes: true });
  read.mockRejectedValueOnce(new Error('offline'));
  expect((await cache.readSelected(location.path, location)).missingTarget).toBe(true);
  cache.invalidate(location.path);
  read.mockResolvedValueOnce({ content: '' });
  expect((await cache.readSelected(location.path, location)).missingTarget).toBeFalsy();
  expect(read).toHaveBeenCalledTimes(3);
});
