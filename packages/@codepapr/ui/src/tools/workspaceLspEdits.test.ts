import { sha256 } from '@codepapr/common';
import { EditHistory, ToolRegistry } from '@codepapr/core';
import { expect, it, vi } from 'vitest';
import { registerWorkspaceTools } from './workspaceTools';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const edit = {
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
  newText: 'bar',
};

function fixture() {
  const files = new Map([['a.ts', 'foo()'], ['b.ts', 'foo()']]);
  const history = new EditHistory();
  const registry = new ToolRegistry();
  const beforeWrite = vi.fn();
  const notify = vi.fn();
  const expectedDigests: Record<string, string> = {};
  const changes = { 'file:///ws/a.ts': [edit], 'file:///ws/b.ts': [edit] };
  registerWorkspaceTools(registry, '/ws', history, notify);
  invoke.mockReset().mockImplementation(async (command, args) => {
    const path = args?.relativePath;
    if (command === 'read_text_file') {
      const content = files.get(path);
      if (content == null) throw new Error('Missing ' + path);
      return { path, content, bytes: content.length, totalLines: 1, startLine: 1, endLine: 1 };
    }
    if (command === 'lsp_request_document') {
      const result = args.method === 'textDocument/rename'
        ? { changes }
        : args.method === 'textDocument/codeAction'
          ? [{ title: 'Fix', edit: { changes } }]
          : [edit];
      return { message: { result }, expectedDigests };
    }
    if (command === 'write_text_file') {
      beforeWrite(path);
      if ((files.get(path) ?? null) !== args.expectedOriginal?.content) throw new Error('FILE_WRITE_CONFLICT');
      files.set(path, args.content);
      return { path, bytes: args.content.length };
    }
    return {};
  });
  const read = (path: string) => registry.execute('read', { relativePath: path });
  const write = (path: string) => registry.execute('write', { relativePath: path, content: 'done' });
  const rename = (signal?: AbortSignal) => registry.execute('lsp_edit', {
    action: 'rename', relativePath: 'a.ts', line: 1, column: 1, newName: 'bar',
  }, { signal });
  const format = () => registry.execute('lsp_edit', { action: 'format', relativePaths: ['a.ts'] });
  const action = () => registry.execute('lsp_edit', {
    action: 'code_action', relativePath: 'a.ts', line: 1, title: 'Fix',
  });
  return { files, history, notify, beforeWrite, read, write, format, rename, action, expectedDigests };
}

it.each(['rename', 'action'] as const)('checks the open document for a secondary %s target before writing', async kind => {
  const env = fixture();
  env.expectedDigests['b.ts'] = sha256('foo()');
  env.files.set('b.ts', 'new()');
  expect(await env[kind]()).toMatchObject({
    ok: false, changedFiles: [], appliedEdits: 0, message: expect.stringMatching(/b\.ts.*重新读取/),
  });
  expect(env.beforeWrite).not.toHaveBeenCalled();
  expect(env.notify).not.toHaveBeenCalled();
  expect(env.history.undoDepth).toBe(0);
  expect([...env.files.values()]).toEqual(['foo()', 'new()']);
  env.files.set('b.ts', 'foo()');
  expect(await env[kind]()).toMatchObject({ ok: true, changedFiles: ['a.ts', 'b.ts'] });
  expect([...env.files.values()]).toEqual(['bar()', 'bar()']);
});

it.each(['format', 'rename'] as const)('rejects %s against a stale read until a full reread', async kind => {
  const env = fixture();
  const path = kind === 'rename' ? 'b.ts' : 'a.ts';
  await env.read(path);
  env.files.set(path, 'foo(42)');
  const result = await env[kind]();
  expect(result).toMatchObject({ ok: false, changedFiles: [], appliedEdits: 0 });
  expect(result).toHaveProperty('message', expect.stringMatching(/重新读取/));
  expect(env.files.get(path)).toBe('foo(42)');
  expect(env.beforeWrite).not.toHaveBeenCalled();
  expect(env.history.undoDepth).toBe(0);
  await env.read(path);
  expect(await env[kind]()).toMatchObject({ ok: true });
  expect(env.files.get(path)).toBe('bar(42)');
  await env.write(path);
  expect(env.files.get(path)).toBe('done');
});

it('preflights every target before renaming the first symbol', async () => {
  const env = fixture();
  env.files.delete('b.ts');
  expect(await env.rename()).toMatchObject({ ok: false, changedFiles: [], appliedEdits: 0 });
  expect(env.files.get('a.ts')).toBe('foo()');
  expect(env.beforeWrite).not.toHaveBeenCalled();
  expect(env.notify).not.toHaveBeenCalled();
});

it.each(['locked', 'cancelled', 'external'])('restores earlier edits on a %s second rename', async cause => {
  const env = fixture();
  const controller = new AbortController();
  env.beforeWrite.mockImplementation(path => {
    if (path === 'a.ts' && cause === 'cancelled') controller.abort();
    if (path === 'b.ts') {
      if (cause === 'external') env.files.set(path, 'newer');
      else throw new Error('locked');
    }
  });
  expect(await env.rename(controller.signal)).toMatchObject({ ok: false, changedFiles: [], appliedEdits: 0 });
  expect(env.files.get('a.ts')).toBe('foo()');
  expect(env.files.get('b.ts')).toBe(cause === 'external' ? 'newer' : 'foo()');
  expect(env.history.undoDepth).toBe(0);
  expect(env.notify).not.toHaveBeenCalled();
});

it('keeps a newer first file and backs up the original if rollback conflicts', async () => {
  const env = fixture();
  env.beforeWrite.mockImplementation(path => {
    if (path === 'b.ts') {
      env.files.set('a.ts', 'changed by editor');
      throw new Error('locked');
    }
  });
  const result = await env.rename();
  expect(result).toMatchObject({ ok: false, message: expect.stringMatching(/回滚失败.*backup/) });
  expect(env.files.get('a.ts')).toBe('changed by editor');
  expect(Array.from(env.files).filter(([p]) => p.endsWith('/backup')).map(([, text]) => text)).toEqual(['foo()']);
  expect(env.notify).toHaveBeenCalledWith(['a.ts']);
  expect(env.history.undoDepth).toBe(0);
});

it('records both files only after the complete rename and refreshes their versions', async () => {
  const env = fixture();
  await env.read('a.ts');
  await env.read('b.ts');
  expect(await env.rename()).toMatchObject({ ok: true, appliedEdits: 2, changedFiles: ['a.ts', 'b.ts'] });
  expect([...env.files.values()]).toEqual(['bar()', 'bar()']);
  expect(env.history.undoDepth).toBe(2);
  await env.write('a.ts');
  await env.write('b.ts');
  expect([...env.files.values()]).toEqual(['done', 'done']);
});
