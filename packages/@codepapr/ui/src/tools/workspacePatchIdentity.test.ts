import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as core from '@codepapr/core';
import { EditHistory, registerSharedToolDispatchers, ToolRegistry } from '@codepapr/core';
import { createWorkspaceToolContext } from './workspaceToolContext';
import { registerWorkspaceFileTools } from './workspaceFileTools';

const invoke = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: Record<string, unknown>): Promise<unknown> => ({})));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
beforeEach(() => { invoke.mockReset(); });

function patch(relativePath: string, search = 'old', replace = 'new') {
  return { relativePath, search, replace };
}

function fixture(workspacePath = '/work', echoWritePath = false) {
  const contents = new Map<string, string>();
  const aliases = new Map<string, string>();
  const writes: Array<{ path: string; content: string }> = [];
  const backups = new Map<string, string>();
  const history = new EditHistory();
  const notify = vi.fn();
  const registry = new ToolRegistry();
  const ctx = createWorkspaceToolContext({ registry, workspacePath, editHistory: history, options: {}, onWorkspaceMutated: notify });
  const authorize = vi.fn(ctx.ensureExternalPathAllowed);
  registerWorkspaceFileTools({ ...ctx, ensureExternalPathAllowed: authorize });
  registerSharedToolDispatchers({ registry });
  const run = (...patches: ReturnType<typeof patch>[]) => registry.execute('patch', { patches });

  const read = vi.fn((path: string) => {
    const actual = aliases.get(path) ?? path;
    const content = contents.get(actual);
    if (content === undefined) throw new Error('unexpected read ' + actual);
    return { path: actual, content, bytes: new TextEncoder().encode(content).length };
  });
  const write = vi.fn((path: string, content: string) => {
    const actual = aliases.get(path) ?? path;
    contents.set(actual, content);
  });
  invoke.mockImplementation(async (command, args) => {
    const path = String(args?.relativePath);
    if (command === 'check_external_path') return { inWorkspace: true };
    if (command === 'read_text_file') return read(path);
    if (command === 'write_text_file') {
      const content = String(args?.content);
      if (path.startsWith('.CodePapr/tool-output/')) {
        backups.set(path, content);
      } else {
        writes.push({ path, content });
        write(path, content);
      }
      return { path: echoWritePath ? path : aliases.get(path) ?? path, bytes: new TextEncoder().encode(content).length };
    }
    throw new Error('unexpected command ' + command);
  });
  return { contents, aliases, writes, backups, history, notify, authorize, run, read, write, registry };
}

it('shows an exact match count with eight locations and skips the diagnostic scan for replaceAll', async () => {
  const { registry, contents } = fixture();
  const scan = vi.spyOn(core, 'summarizeSearchOccurrences');
  try {
    contents.set('many.txt', 'old\r\n'.repeat(100));
    const edit = patch('many.txt');
    await expect(registry.execute('edit', edit)).rejects.toThrow(/匹配到 100 处[\s\S]*L8\n {2}…其余 92 处省略/);
    expect(scan).toHaveBeenCalledWith(expect.any(String), 'old', 8);
    scan.mockClear();
    await registry.execute('edit', { ...edit, replaceAll: true });
    expect(scan).not.toHaveBeenCalled();
    expect(contents.get('many.txt')).toBe('new\r\n'.repeat(100));
  } finally {
    scan.mockRestore();
  }
});

describe('batch edit target identity', () => {
  it.each(['doc/draft.txt', 'original/draft.txt'])('rejects a redirect of a previously read path (%s)', async initial => {
    const { contents, aliases, writes, registry, run } = fixture('/work', true);
    const relativePath = 'doc/draft.txt';
    const moved = 'other/draft.txt';
    contents.set(initial, 'old');
    contents.set(moved, 'old');
    aliases.set(relativePath, initial);
    await registry.execute('read', { relativePath });
    aliases.set(relativePath, moved);
    const write = () => registry.execute('write', { relativePath, content: 'after patch' });
    // Same text in a different file is still a different target.
    await expect(write()).rejects.toThrow(/FILE_WRITE_CONFLICT/);
    expect(writes).toHaveLength(0);
    await registry.execute('read', { relativePath });
    await run(patch(relativePath));
    await write();
    expect(contents.get(moved)).toBe('after patch');
    expect(contents.get(initial)).toBe('old');
    contents.set(moved, 'external');
    await expect(registry.execute('write', { relativePath: moved, content: 'wrong' })).rejects.toThrow(/FILE_WRITE_CONFLICT/);
    expect(contents.get(moved)).toBe('external');
  });

  const relative = 'src/中文 文件.txt';
  const absolute = 'C:\\项目\\src\\中文 文件.txt';

  it.each([[relative, absolute], [absolute, relative]])('authorizes each path and writes only via the first request %s', async (first, second) => {
    const { contents, aliases, writes, history, notify, authorize, run } = fixture('C:\\项目');
    aliases.set(absolute, relative);
    contents.set(relative, 'old\r\nkeep\n');
    const result = await run(patch(first), patch(second, 'new', 'done'));
    expect(result).toMatchObject({ totalFiles: 1, totalPatches: 2, totalReplacements: 2 });
    expect(authorize.mock.calls.map(([path, op]) => [path, op])).toEqual([[first, 'write'], [second, 'write']]);
    expect(writes).toEqual([{ path: first, content: 'done\r\nkeep\n' }]);
    expect(notify).toHaveBeenCalledExactlyOnceWith([relative]);
    expect(history.undoDepth).toBe(1);
    expect(history.undo()).toEqual({ path: relative, content: 'old\r\nkeep\n' });
  });

  it('keeps access working when the workspace itself is a link to the real absolute root', async () => {
    const { aliases, contents, writes, run } = fixture('/linked/project');
    aliases.set('/real/project/' + relative, relative);
    contents.set(relative, 'old');
    await run(patch('/real/project/' + relative), patch(relative, 'new', 'done'));
    expect(writes).toEqual([{ path: '/real/project/' + relative, content: 'done' }]);
  });

  it('denies an unapproved alias before any write', async () => {
    const { contents, writes, run, authorize, read } = fixture();
    contents.set('a.txt', 'old');
    authorize.mockImplementation(async path => { if (path === '/work/a.txt') throw new Error('denied'); });
    await expect(run(patch('a.txt'), patch('/work/a.txt'))).rejects.toThrow('denied');
    expect(read).not.toHaveBeenCalledWith('/work/a.txt');
    expect(writes).toEqual([]);
  });

  it('rejects contradictory snapshots for the same resolved file', async () => {
    const { contents, writes, run, read } = fixture();
    contents.set('a.txt', 'old');
    read.mockImplementation(path => ({ path: 'a.txt', bytes: 3, content: path === 'a.txt' ? 'old' : 'old user edit' }));
    await expect(run(patch('a.txt'), patch('/work/a.txt'))).rejects.toThrow(/不一致|已修改/);
    expect(writes).toEqual([]);
  });

  it('keeps POSIX case-sensitive siblings independent', async () => {
    const { contents, run } = fixture();
    contents.set('A.txt', 'old');
    contents.set('a.txt', 'old');
    await run(patch('A.txt', 'old', 'upper'), patch('a.txt', 'old', 'lower'));
    expect([...contents.values()]).toEqual(['upper', 'lower']);
  });

  it('rejects a redirected path into an internal workspace directory before editing', async () => {
    const { contents, aliases, writes, run } = fixture();
    aliases.set('link.txt', '.CodePapr/secret.txt');
    contents.set('.CodePapr/secret.txt', 'old');
    await expect(run(patch('link.txt'))).rejects.toThrow(/\.CodePapr/);
    expect(writes).toEqual([]);
  });

  it('keeps parent directory aliases working while grouping by the host path', async () => {
    const { contents, aliases, writes, run } = fixture();
    aliases.set('mounted/a.txt', 'real/a.txt');
    contents.set('real/a.txt', 'old');
    await run(patch('mounted/a.txt'), patch('real/a.txt', 'new', 'done'));
    expect(writes).toEqual([{ path: 'mounted/a.txt', content: 'done' }]);
  });

  it('refuses a change of destination even when both files have identical content', async () => {
    const { read, writes, run } = fixture();
    read.mockImplementationOnce(() => ({ path: 'first.txt', content: 'old', bytes: 3 }));
    read.mockImplementation(() => ({ path: 'second.txt', content: 'old', bytes: 3 }));
    await expect(run(patch('a.txt'))).rejects.toThrow(/路径|目标/);
    expect(writes).toEqual([]);
  });

  it('rolls back using the same request path only once after alias merging', async () => {
    const { contents, aliases, writes, history, notify, run, write } = fixture();
    aliases.set('/work/a.txt', 'a.txt');
    contents.set('a.txt', 'old');
    contents.set('b.txt', 'old');
    const initial = write.getMockImplementation()!;
    write.mockImplementation((path, content) => {
      if (path === 'b.txt') throw new Error('disk full');
      initial(path, content);
    });
    await expect(run(patch('/work/a.txt'), patch('a.txt', 'new', 'done'), patch('b.txt'))).rejects.toThrow(/第 2\/2 个文件.*回滚前 1 个文件/);
    expect(writes.filter(item => item.path !== 'b.txt')).toEqual([
      { path: '/work/a.txt', content: 'done' }, { path: '/work/a.txt', content: 'old' },
    ]);
    expect(history.undoDepth).toBe(0);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('batch edit recovery', () => {
  it('does not overwrite an external change that arrived after the initial reads', async () => {
    const { contents, writes, run, read } = fixture();
    contents.set('a.txt', 'old');
    contents.set('b.txt', 'old');
    const initial = read.getMockImplementation()!;
    read.mockImplementation(path => {
      if (path === 'b.txt') contents.set('a.txt', 'external update');
      return initial(path);
    });
    await expect(run(patch('a.txt'), patch('b.txt'))).rejects.toThrow(/已修改|不一致/);
    expect(writes).toEqual([]);
    expect(contents.get('a.txt')).toBe('external update');
  });

  it('avoids rolling back over a newer edit and preserves the original in an artifact', async () => {
    const { contents, backups, run, write } = fixture();
    contents.set('a.txt', 'old');
    contents.set('b.txt', 'old');
    const initial = write.getMockImplementation()!;
    write.mockImplementation((path, content) => {
      if (path === 'b.txt') {
        contents.set('a.txt', 'external update');
        throw new Error('disk full');
      }
      initial(path, content);
    });
    await expect(run(patch('a.txt'), patch('b.txt'))).rejects.toThrow(/a.txt 回滚失败.*已备份/);
    expect(contents.get('a.txt')).toBe('external update');
    expect([...backups.values()]).toContain('old');
  });

  it('checks for silent rollback write failures', async () => {
    const { contents, backups, run, write } = fixture();
    contents.set('a.txt', 'old');
    contents.set('b.txt', 'old');
    write.mockImplementation((path, content) => {
      if (path === 'b.txt') throw new Error('disk full');
      if (content !== 'old') contents.set(path, content);
    });
    await expect(run(patch('a.txt'), patch('b.txt'))).rejects.toThrow(/a.txt 回滚失败.*已备份/);
    expect(contents.get('a.txt')).toBe('new');
    expect([...backups.values()]).toContain('old');
  });

  it('isolates old contents and retains source names for colliding or long paths', async () => {
    const { contents, backups, run, write } = fixture();
    const paths = ['a/b_c.txt', 'a_b/c.txt', '目录/'.repeat(55) + 'long.txt'];
    paths.forEach((path, i) => contents.set(path, 'old ' + i));
    contents.set('fail.txt', 'old');
    write.mockImplementation((path, content) => {
      if (path === 'fail.txt' || content.startsWith('old')) throw new Error('disk full');
      contents.set(path, content);
    });
    const failure = await run(...paths.map(path => patch(path)), patch('fail.txt')).catch(error => String(error));
    for (const [i, path] of paths.entries()) {
      const entry = [...backups].find(([, value]) => value === 'old ' + i);
      expect(entry).toBeDefined();
      const saved = entry![0];
      expect(saved).toMatch(/^\.CodePapr\/tool-output\/rollback-failed-[\w-]+\/backup$/);
      expect(backups.get(saved.slice(0, -6) + 'source.txt')).toBe(path);
      expect(failure).toContain(path + ' 回滚失败');
      expect(failure).toContain(saved);
    }
    expect(backups.size).toBe(6);
  });
});
