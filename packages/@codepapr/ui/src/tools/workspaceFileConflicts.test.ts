import { EditHistory, ToolRegistry } from '@codepapr/core';
import { expect, it, vi } from 'vitest';
import { createWorkspaceToolContext } from './workspaceToolContext';
import { registerWorkspaceTools } from './workspaceTools';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

function fixture(withHistory = true) {
  const files = new Map([['a.txt', 'old'], ['b.txt', 'old']]);
  const beforeWrite = vi.fn();
  const registry = new ToolRegistry();
  const history = new EditHistory();
  const notify = vi.fn();
  registerWorkspaceTools(registry, '/ws', withHistory ? history : undefined, notify);
  const context = createWorkspaceToolContext({
    registry, workspacePath: '/ws', editHistory: history, onWorkspaceMutated: notify, options: {},
  });
  const host = context.getWorkspaceHost();
  invoke.mockReset().mockImplementation(async (cmd, { relativePath: path, content, expectedOriginal }) => {
    if (cmd === 'read_text_file') {
      const value = files.get(path);
      if (value == null) throw new Error('No such file (os error 2)');
      return { path, content: value, bytes: value.length };
    }
    if (cmd === 'write_text_file') {
      beforeWrite(path, content, expectedOriginal);
      if (expectedOriginal && (files.get(path) ?? null) !== expectedOriginal.content) throw new Error('FILE_WRITE_CONFLICT');
      files.set(path, content);
      return { path, bytes: content.length };
    }
    return {};
  });
  return { files, history, notify, beforeWrite, host, registry };
}

const edit = { relativePath: 'a.txt', search: 'old', replace: 'new', content: 'new' };

it.each(['write', 'edit', 'patch', 'lsp'])('%s respects a change between the final check and replacement', async tool => {
  const { files, beforeWrite, registry, host, history, notify } = fixture();
  beforeWrite.mockImplementationOnce(() => files.set('a.txt', 'external edit'));
  const run = tool === 'lsp' ? host.writeTextFile!(edit) :
    registry.execute(tool, tool === 'patch' ? { patches: [edit] } : edit);
  await expect(run).rejects.toThrow(/a\.txt.*已.*重新读取/);
  expect(files.get('a.txt')).toBe('external edit');
  expect(history.undoDepth).toBe(0);
  expect(notify).not.toHaveBeenCalled();
});

it.each([null, ''])('checks the original %j even without an undo history', async original => {
  const { files, beforeWrite, registry } = fixture(false);
  if (original === null) files.delete('a.txt');
  else files.set('a.txt', original);
  await registry.execute('write', edit);
  expect(beforeWrite).toHaveBeenCalledExactlyOnceWith('a.txt', 'new', { content: original });
  expect(files.get('a.txt')).toBe('new');
});

it('does not treat a read error as permission to create or replace the file', async () => {
  const { beforeWrite, registry } = fixture();
  invoke.mockRejectedValueOnce(new Error('Access denied (os error 5)'));
  await expect(registry.execute('write', edit)).rejects.toThrow('Access denied');
  expect(beforeWrite).not.toHaveBeenCalled();
});

it('requires a complete read before creating an undo record', async () => {
  const { beforeWrite, registry } = fixture();
  invoke.mockResolvedValueOnce(null);
  await expect(registry.execute('write', edit)).rejects.toThrow(/原文/);
  expect(beforeWrite).not.toHaveBeenCalled();
});

it('preserves an external edit during rollback and reports a separate backup of the original', async () => {
  const { files, beforeWrite, registry, history } = fixture();
  beforeWrite.mockImplementation((path, content) => {
    if (path === 'b.txt') throw new Error('disk full');
    if (path === 'a.txt' && content === 'old') files.set('a.txt', 'changed during rollback');
  });
  await expect(registry.execute('patch', { patches: [edit, { ...edit, relativePath: 'b.txt' }] }))
    .rejects.toThrow(/a.txt 回滚失败.*已备份/);
  expect(beforeWrite).toHaveBeenCalledWith('a.txt', 'old', { content: 'new' });
  expect(files.get('a.txt')).toBe('changed during rollback');
  expect([...files].find(([path]) => path.endsWith('/backup'))?.[1]).toBe('old');
  expect(history.undoDepth).toBe(0);
});

it.each(['用户修改', null, 'x'.repeat(65536)])('protects changes after a complete read, even when a later read is partial (case %#)', async current => {
  const { files, beforeWrite, registry, history, notify } = fixture();
  files.set('a.txt', '');
  await registry.execute('read', { relativePath: 'a.txt' });
  if (current == null) files.delete('a.txt');
  else {
    files.set('a.txt', current);
    invoke.mockResolvedValueOnce({ path: 'a.txt', content: current.slice(0, 1), truncatedByBytes: true });
    await registry.execute('read', { relativePath: 'a.txt', maxBytes: 1 });
  }
  await expect(registry.execute('write', edit)).rejects.toThrow(/FILE_WRITE_CONFLICT.*a\.txt.*重新读取/);
  expect(beforeWrite).not.toHaveBeenCalled();
  expect(files.get('a.txt') ?? null).toBe(current);
  expect(history.undoDepth).toBe(0);
  expect(notify).not.toHaveBeenCalled();
});

it('keeps partial symbol windows out of the baseline and accepts an intentional full reread', async () => {
  const { files, registry } = fixture();
  const relativePath = 'a.txt';
  const text = 'before\n'.repeat(40) + 'target\n' + 'after\n'.repeat(50);
  files.set(relativePath, text);
  const readSymbol = () => registry.execute('read', { relativePath, symbol: 'target' });
  expect(await readSymbol()).toMatchObject({ truncatedByRange: true, startLine: 36, endLine: 61 });
  await registry.execute('write', { relativePath, content: text + 'added' });
  files.set(relativePath, text);
  await readSymbol();
  await expect(registry.execute('write', edit)).rejects.toThrow(/FILE_WRITE_CONFLICT/);
  // Missing symbol returns the entire file, so it is also a fresh read.
  await registry.execute('read', { relativePath, symbol: 'missing' });
  await registry.execute('write', edit);
  expect(files.get(relativePath)).toBe('new');
});

it('advances the current version after each successful edit, patch or LSP change', async () => {
  const { files, registry, host } = fixture();
  await registry.execute('read', { relativePath: 'a.txt' });
  await registry.execute('edit', edit);
  await registry.execute('write', { ...edit, content: 'old' });
  await registry.execute('patch', { patches: [edit] });
  await registry.execute('write', { ...edit, content: 'last' });
  await host.writeTextFile!({ ...edit, content: 'formatted' });
  await registry.execute('write', { ...edit, content: 'done' });
  expect(files.get('a.txt')).toBe('done');
});
