import { beforeEach, expect, it, vi } from 'vitest';
import { readWorkspaceFile } from './workspaceFileRead';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
beforeEach(() => { invoke.mockReset(); });

it.each(['\n', '\r\n', '\r', 'mixed'])('preserves %j line endings and host offsets in AST and text windows', async separator => {
  // U+0130 lowercases to two code points. Offsets into a lowercased copy need not match the source.
  const lines = Array.from({ length: 100 }, (_, i) => i === 50 ? 'Needle' : i === 2 ? 'İ' : 'line ' + (i + 1));
  const slice = (first: number, last: number) => lines.slice(first - 1, last).map((line, i, selected) => {
    const eol = separator === 'mixed' ? ['\r', '\n', '\r\n'][(first + i) % 3] : separator;
    return i === selected.length - 1 ? line : line + eol;
  }).join('');
  invoke.mockImplementation(async command => command === 'extract_file_symbols'
    ? [{ name: 'Needle', kind: 'function', line: 51, endLine: 53 }]
    : { content: slice(1, 100), startLine: 6, totalLines: 150, truncatedByRange: true });

  const text = await readWorkspaceFile('/work', { relativePath: 'a.txt', symbol: 'needle' });
  expect(text).toMatchObject({ startLine: 51, endLine: 76, truncatedByRange: true, content: slice(46, 71) });
  const ast = await readWorkspaceFile('/work', { relativePath: 'a.ts', symbol: 'needle' });
  expect(ast).toMatchObject({ startLine: 56, endLine: 58, truncatedByRange: true, content: slice(51, 53) });
});

it('recognizes a whole-file window with a terminal newline and no phantom final line', async () => {
  const content = 'needle\r\nlast\n';
  invoke.mockResolvedValue({ content, startLine: 1, totalLines: 2, truncatedByRange: false });
  await expect(readWorkspaceFile('/work', { relativePath: 'a.txt', symbol: 'needle' })).resolves.toMatchObject({
    startLine: 1, endLine: 2, content, truncatedByRange: false,
  });
});

it('does not describe a byte-limited symbol miss as a complete read', async () => {
  invoke.mockResolvedValue({ content: 'part', truncatedByBytes: true });
  const result = await readWorkspaceFile('/work', { relativePath: 'a.txt', symbol: 'missing' });
  expect(result).toMatchObject({ truncatedByBytes: true, note: expect.stringContaining('部分内容') });
});
