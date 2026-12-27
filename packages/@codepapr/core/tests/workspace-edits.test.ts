import { describe, expect, it } from 'vitest';
import {
  applySearchReplaceDiff, applySearchReplacePatch, findFileUriForRelativePath,
  performWorkspaceApplyCodeAction, performWorkspaceFixDiagnostics, performWorkspaceFormatFiles,
  performWorkspaceRename, relativePathFromFileUri, workspaceFileUri,
  registerSharedToolDispatchers, ToolRegistry, WORKSPACE_INTELLIGENCE_TOOL_DEFINITIONS,
} from '../src';
import type { WorkspaceHost } from '../src/tool/workspace/host';

const file = { relativePath: 'src/a.ts', languageId: 'typescript' };
const position = { ...file, line: 1, column: 1 };
const rename = { ...position, newName: 'bar' };
const edit = (newText: string, start = 0, end = 3) => ({
  range: { start: { line: 0, character: start }, end: { line: 0, character: end } },
  newText,
});
const change = (newText: string) => ({ changes: { 'file:///proj/src/a.ts': [edit(newText)] } });

function fixture(response: unknown) {
  const files = new Map([
    ['src/a.ts', 'foo\r\n'],
    ['src/b.ts', 'foo\r\n'],
    ['proj/src/a.ts', 'unrelated'],
  ]);
  const writes: string[] = [];
  const requests: string[] = [];
  const host: WorkspaceHost = {
    workspacePath: '/proj',
    async listFiles() { return { entries: [] }; },
    async runCommand() { throw new Error('unexpected shell'); },
    async readTextFile({ relativePath }) {
      const path = relativePath.replace(/^\/proj\//, '');
      const content = files.get(path);
      if (content === undefined) throw new Error('missing ' + path);
      return { content, path, bytes: new TextEncoder().encode(content).length };
    },
    async writeTextFile({ relativePath, content }) {
      writes.push(relativePath);
      files.set(relativePath, content);
      return { path: relativePath, bytes: new TextEncoder().encode(content).length };
    },
    languageService: {
      async request({ relativePath }) {
        requests.push(relativePath);
        return response as never;
      },
    },
  };
  return { host, files, writes, requests };
}

describe('workspace text patches', () => {
  it('applies two spellings of one file in order, keeping the original key for rollback', () => {
    const first = '中文 目录\\a.ts';
    const second = '中文 目录/./a.ts';
    const content = 'foo\r\n🦊bar\n';
    const result = applySearchReplaceDiff({ [first]: content, [second]: content }, [
      { relativePath: first, search: 'foo', replace: 'one' },
      { relativePath: second, search: 'bar', replace: 'two' },
    ]);
    expect(result.files).toEqual([{ path: first, content: 'one\r\n🦊two\n', patches: 2, replacements: 2 }]);
  });

  it('rejects conflicting snapshots for aliases instead of overwriting a newer version', () => {
    expect(() => applySearchReplaceDiff({ 'src/a': 'old', 'src//a': 'new' }, [
      { relativePath: 'src/a', search: 'old', replace: 'A' },
      { relativePath: 'src//a', search: 'new', replace: 'B' },
    ])).toThrow(/不一致|已修改/);
  });

  it('keeps same-name files in two distinct directories apart', () => {
    const result = applySearchReplaceDiff({ 'A/a': 'foo', 'a/a': 'foo' }, [
      { relativePath: 'A/a', search: 'foo', replace: 'upper' },
      { relativePath: 'a/a', search: 'foo', replace: 'lower' },
    ]);
    expect(result.files.map(f => f.content)).toEqual(['upper', 'lower']);
  });

  it.each([['\uD83E', 'x'], ['ok', '\uDD8A']])('rejects a broken UTF-16 operand', (search, replace) => {
    expect(() => applySearchReplacePatch('🦊ok', { search, replace })).toThrow(/UTF-16/);
  });
});

describe('workspace URI identity', () => {
  it.each([
    ['C:\\源码', 'C:\\源码\\a b#?.ts', 'a b#?.ts'],
    ['//s/share', '\\\\s\\share\\a b.ts', 'a b.ts'],
    ['/proj', '/proj/src/a%23.ts', 'src/a%23.ts'],
  ])('round-trips absolute paths once under %s', (root, absolute, expected) => {
    const uri = workspaceFileUri(root, absolute);
    expect(relativePathFromFileUri(root, uri)).toBe(expected);
  });

  it('distinguishes POSIX case and prefers exact diagnostic URIs', () => {
    const uris = ['file:///proj/src/A.ts', 'file:///proj/src/a.ts'];
    expect(findFileUriForRelativePath('/proj', 'src/a.ts', uris)).toBe(uris[1]);
    expect(findFileUriForRelativePath('/proj', 'src/a.ts', [uris[0]])).toBeUndefined();
    expect(relativePathFromFileUri('/Proj', uris[1])).toBeNull();
    expect(findFileUriForRelativePath('C:/proj', 'src/a.ts', ['file:///c:/PROJ/src/A.ts'])).toBeDefined();
  });

  it.each(['a%2Fb.ts', 'a%5Cb.ts', 'a.ts?v=1', 'a.ts#part', 'a%00.ts'])('rejects ambiguous URI %s', (path) => {
    expect(relativePathFromFileUri('/proj', 'file:///proj/' + path)).toBeNull();
  });
});

describe('structured workspace edits', () => {
  it('dispatches an absolute in-project file to one relative document without touching its sibling', async () => {
    const { host, files, requests, writes } = fixture([edit('bar')]);
    const registry = new ToolRegistry();
    registerSharedToolDispatchers({ registry });
    registry.register(WORKSPACE_INTELLIGENCE_TOOL_DEFINITIONS.find(t => t.name === 'workspace_format_files')!,
      args => performWorkspaceFormatFiles(host, (args.relativePaths as string[]).map(relativePath => ({ ...file, relativePath }))));
    const result = await registry.execute('lsp_edit', { action: 'format', relativePaths: ['/proj/src/a.ts'] });
    expect(result).toMatchObject({ ok: true, changedFiles: ['src/a.ts'] });
    expect(requests).toEqual(['src/a.ts']);
    expect(writes).toEqual(['src/a.ts']);
    expect(files.get('src/a.ts')).toBe('bar\r\n');
    expect(files.get('proj/src/a.ts')).toBe('unrelated');
  });

  it('skips no-op edits without claiming or recording a write', async () => {
    const { host, writes } = fixture([edit('foo')]);
    const result = await performWorkspaceFormatFiles(host, [file]);
    expect(result).toMatchObject({ ok: false, appliedEdits: 0, changedFiles: [] });
    expect(writes).toEqual([]);
  });

  it('never normalizes a rejected parent traversal into an editable path', async () => {
    const { host, requests, writes } = fixture([edit('bar')]);
    const result = await performWorkspaceFormatFiles(host, [{ ...file, relativePath: 'src/../src/a.ts' }]);
    expect(result.ok).toBe(false);
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('deduplicates format requests before the language service edits a file twice', async () => {
    const { host, requests, writes } = fixture([edit(';', 0, 0)]);
    const result = await performWorkspaceFormatFiles(host, [file, { ...file, relativePath: './src\\a.ts' }]);
    expect(result.appliedEdits).toBe(1);
    expect(requests).toEqual([file.relativePath]);
    expect(writes).toEqual([file.relativePath]);
  });

  it('rejects reads redirected to another document', async () => {
    const { host, requests, writes } = fixture(change('bar'));
    host.readTextFile = async () => ({ content: 'foo', path: 'src/b.ts', bytes: 3 });
    expect((await performWorkspaceRename(host, rename)).ok).toBe(false);
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('preserves UTF-16 positions around emoji while rejecting positions inside one', async () => {
    for (const end of [1, 2]) {
      const { host, writes, files } = fixture([edit('狐', 0, end)]);
      files.set(file.relativePath, '🦊尾\r\n');
      const result = await performWorkspaceFormatFiles(host, [file]);
      expect(result.ok).toBe(end === 2);
      expect(files.get(file.relativePath)).toBe(end === 2 ? '狐尾\r\n' : '🦊尾\r\n');
      expect(writes).toHaveLength(end === 2 ? 1 : 0);
    }
  });

  it('keeps partial failures visible in format and reports only actual changes', async () => {
    const { host, writes } = fixture([edit('bar')]);
    const write = host.writeTextFile!;
    host.writeTextFile = async opts => {
      if (opts.relativePath === 'src/b.ts') throw new Error('disk full');
      return write(opts);
    };
    const result = await performWorkspaceFormatFiles(host, [file, { ...file, relativePath: 'src/b.ts' }]);
    expect(result).toMatchObject({ ok: false, appliedEdits: 1, changedFiles: ['src/a.ts'], failedFiles: ['src/b.ts'] });
    expect(result.message).toContain('src/b.ts');
    expect(writes).toEqual([file.relativePath]);
  });

  it('retains already written files when the next format request throws', async () => {
    const { host } = fixture([edit('bar')]);
    const request = host.languageService!.request;
    host.languageService!.request = async opts => {
      if (opts.relativePath === 'src/b.ts') throw new Error('server stopped');
      return request(opts);
    };
    const result = await performWorkspaceFormatFiles(host, [file, { ...file, relativePath: 'src/b.ts' }]);
    expect(result).toMatchObject({ ok: false, changedFiles: [file.relativePath], failedFiles: ['src/b.ts'] });
    expect(result.message).toContain('server stopped');
  });

  it('does not turn a truncated source into a clean format result', async () => {
    const { host, writes, requests } = fixture([edit('xyz')]);
    host.readTextFile = async () => ({ content: 'foo', bytes: 3, truncatedByBytes: true });
    const result = await performWorkspaceFormatFiles(host, [file]);
    expect(result.failedFiles).toEqual([file.relativePath]);
    expect(result.message).toContain('截断');
    expect(writes).toEqual([]);
    expect(requests).toEqual([]);
  });

  it('rejects stale source positions before any multi-file changes', async () => {
    const { host, files, writes } = fixture({ changes: {
      'file:///proj/src/b.ts': [edit('bar')], ...change('bar').changes,
    } });
    const request = host.languageService!.request;
    host.languageService!.request = async opts => {
      files.set(file.relativePath, 'user edit\r\n');
      return request(opts);
    };
    const result = await performWorkspaceRename(host, rename);
    expect(result.ok).toBe(false);
    expect(writes).toEqual([]);
    expect(files.get(file.relativePath)).toBe('user edit\r\n');
  });

  it('refuses an unsupported resource operation mixed with text edits', async () => {
    const { host, writes } = fixture({ documentChanges: [
      { textDocument: { uri: 'file:///proj/src/a.ts' }, edits: [edit('bar')] },
      { kind: 'rename', oldUri: 'file:///proj/src/a.ts', newUri: 'file:///proj/src/b.ts' },
    ] });
    const result = await performWorkspaceRename(host, rename);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('rename');
    expect(writes).toEqual([]);
  });

  it('refuses an edit requiring an unsupported follow-up command', async () => {
    const { host, writes } = fixture([{ kind: 'quickfix', edit: change('bar'), command: { command: 'external' } }]);
    expect((await performWorkspaceFixDiagnostics(host, position)).ok).toBe(false);
    expect(writes).toEqual([]);
  });

  it('honours documentChanges over stale legacy changes and skips redundant replacements', async () => {
    const { host, files } = fixture({
      ...change('ignored'),
      documentChanges: [{ textDocument: { uri: 'file:///proj/src/a.ts' }, edits: [edit('foo'), edit('!', 3, 3)] }],
    });
    const result = await performWorkspaceRename(host, rename);
    expect(result).toMatchObject({ ok: true, appliedEdits: 1 });
    expect(files.get(file.relativePath)).toBe('foo!\r\n');
  });

  it('never applies a valid subset of changes targeting a differently cased POSIX root', async () => {
    const { host, writes } = fixture({ changes: {
      ...change('bar').changes, 'file:///Proj/src/b.ts': [edit('bar')],
    } });
    expect((await performWorkspaceRename(host, rename)).ok).toBe(false);
    expect(writes).toEqual([]);
  });

  it('chooses only enabled actions in the requested kind hierarchy', async () => {
    const { host, files } = fixture([
      { kind: 'quickfix', disabled: { reason: 'outdated' }, isPreferred: true, edit: change('disabled') },
      { kind: 'quickfixOther', isPreferred: true, edit: change('wrong') },
      { kind: 'quickfix.import', edit: change('correct') },
    ]);
    const result = await performWorkspaceApplyCodeAction(host, { ...position, kind: 'quickfix' });
    expect(result.ok).toBe(true);
    expect(files.get(file.relativePath)).toBe('correct\r\n');
  });

  it('does not retry a failed preferred quickfix through an identical fallback request', async () => {
    const { host, requests } = fixture([{ kind: 'quickfix', isPreferred: true, edit: change('bar') }]);
    host.writeTextFile = async () => { throw new Error('denied'); };
    const result = await performWorkspaceFixDiagnostics(host, position);
    expect(result.ok).toBe(false);
    expect(requests).toHaveLength(1);
  });
});
