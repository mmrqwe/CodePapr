// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useFileTree } from './useFileTree';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  refresh: (_changed: boolean) => Promise.resolve(),
  store: { noteWorkspaceMutation: vi.fn() },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: bridge.invoke }));
vi.mock('../../store/agentStore', () => ({ useAgentStore: { getState: () => bridge.store } }));
vi.mock('../insights/graphInputs', () => ({ EXPLORER_DEPTH: 6 }));
vi.mock('../../hooks/workspaceWatcher', () => ({
  watchWorkspace(_path: string, refresh: typeof bridge.refresh) {
    bridge.refresh = refresh;
    return () => {};
  },
}));

function listing(dirs: string[], files: string[], truncated = false) {
  return {
    truncated,
    entries: [...dirs, ...files].map((path) => ({
      path, name: path.split('/').at(-1)!, isDir: dirs.includes(path), hasChildren: dirs.includes(path), bytes: 0,
    })),
  };
}

describe('workspace tree refresh and selection', () => {
  let root: Root;
  let tree: ReturnType<typeof useFileTree>;

  function App({ selected }: { selected: string | null }) {
    tree = useFileTree('/project', selected);
    return null;
  }
  const render = (selected: string | null) => act(async () => root.render(<App selected={selected} />));
  const toggle = (path: string) => act(() => tree.toggleDirectory(path));
  const refresh = () => act(() => bridge.refresh(true));
  const paths = () => tree.visibleRows.map((row) => row.path);

  beforeEach(() => {
    root = createRoot(document.createElement('div'));
    bridge.invoke.mockReset().mockResolvedValue(listing(['src', 'src/deep'], ['src/deep/file.ts']));
  });
  afterEach(() => act(() => root.unmount()));

  const page = (start: number, total: number, files: string[], folders: string[] = []) =>
    ({ ...listing(folders, files, true), page: { start, total } });

  it('uses native anchors, keeps display sorting and refreshes the same root page after inserts', async () => {
    const first = page(0, 5, ['file10', 'file2'], ['src']);
    bridge.invoke.mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page(3, 5, ['file3', 'file4']))
      .mockResolvedValueOnce(page(4, 6, ['file3', 'file4']))
      .mockResolvedValueOnce(page(1, 6, ['file10', 'file2'], ['src']));
    await render('file2');
    expect(paths()).toEqual(['src', 'file2', 'file10']);
    await act(() => tree.turnPage(tree.visiblePages[0], 'after'));
    expect(bridge.invoke).toHaveBeenLastCalledWith('list_workspace_files', expect.objectContaining({
      page: { direction: 'after', name: 'file2', isDir: false },
    }));
    expect(paths()).toEqual(['file3', 'file4']);
    await refresh();
    expect(bridge.invoke).toHaveBeenLastCalledWith('list_workspace_files', expect.objectContaining({
      page: { direction: 'from', name: 'file3', isDir: false },
    }));
    expect(tree.visiblePages[0]).toMatchObject({ start: 4, end: 6, total: 6 });
    await act(() => tree.turnPage(tree.visiblePages[0], 'before'));
    expect(paths()).toEqual(['src', 'file2', 'file10']);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
  });

  it('jumps once per missing level to a selected file and removes pages hidden by a parent collapse', async () => {
    bridge.invoke.mockResolvedValueOnce(page(0, 90_000, [], ['a']))
      .mockResolvedValueOnce(page(44_000, 90_000, [], ['z']))
      .mockResolvedValueOnce(page(0, 40_000, ['z/first']))
      .mockResolvedValueOnce(page(39_999, 40_000, ['z/中文 [1].ts']));
    await render('z/中文 [1].ts');
    expect(paths()).toEqual(['z', 'z/中文 [1].ts']);
    expect(tree.visiblePages.map(p => p.path)).toEqual(['', 'z']);
    expect(bridge.invoke.mock.calls.map(([, args]) => args.page)).toEqual([
      { direction: 'first' }, { direction: 'from', name: 'z', isDir: true },
      { direction: 'first' }, { direction: 'from', name: '中文 [1].ts', isDir: false },
    ]);
    await toggle('z');
    expect(paths()).toEqual(['z']);
    expect(tree.visiblePages.map(p => p.path)).toEqual(['']);
  });

  it('does not scan pages or replace the current page to locate an absent file', async () => {
    bridge.invoke.mockResolvedValueOnce(page(0, 20_000, ['a']))
      .mockResolvedValueOnce(page(10_000, 20_000, ['unrelated']));
    await render('missing');
    expect(paths()).toEqual(['a']);
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
  });

  it('finds a renamed item outside the current page even if the visible range and count stayed equal', async () => {
    const first = page(0, 20_000, ['a']);
    bridge.invoke.mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page(18_000, 20_000, ['unrelated']))
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(page(17_000, 20_000, ['new.ts']));
    await render('new.ts');
    expect(paths()).toEqual(['a']);
    await refresh();
    expect(paths()).toEqual(['new.ts']);
    expect(bridge.invoke).toHaveBeenCalledTimes(4);
  });

  it('ignores obsolete navigation after a different selection and a late watcher result after paging', async () => {
    const first = page(0, 20_000, ['a']);
    let finish!: (value: typeof first) => void;
    const later = () => new Promise(resolve => { finish = resolve; });
    bridge.invoke.mockResolvedValueOnce(first).mockImplementationOnce(later)
      .mockImplementationOnce(later).mockResolvedValueOnce(page(10_000, 20_000, ['z']));
    await render('z');
    await render('a');
    await act(async () => finish(page(10_000, 20_000, ['z'])));
    expect(paths()).toEqual(['a']);
    const watching = bridge.refresh(false);
    await act(() => tree.turnPage(tree.visiblePages[0], 'after'));
    await act(async () => { finish(first); await watching; });
    expect(paths()).toEqual(['z']);
  });

  it('refreshes the new window when a file changed while that page was being read', async () => {
    const first = page(0, 20_000, ['a']);
    let finish!: (value: typeof first) => void;
    bridge.invoke.mockResolvedValueOnce(first).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(first).mockResolvedValueOnce(page(10_000, 20_000, ['x', 'z']));
    await render(null);
    const turn = tree.turnPage(tree.visiblePages[0], 'after');
    await refresh();
    await act(async () => { finish(page(10_000, 20_000, ['x', 'y'])); await turn; });
    expect(paths()).toEqual(['x', 'z']);
    expect(bridge.invoke.mock.calls.at(-1)?.[1].page).toEqual({ direction: 'from', name: 'x', isDir: false });
  });

  it('retains a readable page if a page request fails, and retries without changing the selection', async () => {
    bridge.invoke.mockResolvedValueOnce(page(0, 20_000, ['a'])).mockRejectedValueOnce(Error('read error'))
      .mockResolvedValueOnce(page(10_000, 20_000, ['z']));
    await render('a');
    await act(() => tree.turnPage(tree.visiblePages[0], 'after'));
    expect(paths()).toEqual(['a']);
    expect(tree.folderError).toContain('read error');
    await act(() => tree.turnPage(tree.visiblePages[0], 'after'));
    expect(paths()).toEqual(['z']);
    expect(tree.folderError).toBe('');
  });

  it('keeps the truncation signal without offering paging when connected to an older host', async () => {
    bridge.invoke.mockResolvedValue(listing([], ['a'], true));
    await render('z');
    expect(tree.treeTruncated).toBe(true);
    expect(tree.visiblePages).toEqual([]);
    expect(bridge.invoke).toHaveBeenCalledOnce();
  });

  it('reloads an expanded branch when its children no longer fit, including deeper expanded rows', async () => {
    await render('src/deep/file.ts');
    expect(paths()).toContain('src/deep/file.ts');
    bridge.invoke.mockResolvedValueOnce(listing(['src'], ['last.txt'], true))
      .mockResolvedValueOnce(listing(['src/deep'], ['src/deep/file.ts', 'src/new.ts']));
    await refresh();
    expect(paths()).toEqual(['src', 'src/deep', 'src/deep/file.ts', 'src/new.ts', 'last.txt']);
    expect(tree.loadedDirectories).toEqual(['src']);
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
  });

  it('respects a manual collapse during the targeted refresh', async () => {
    await render('src/deep/file.ts');
    let finish!: (rows: ReturnType<typeof listing>) => void;
    bridge.invoke.mockResolvedValueOnce(listing(['src'], [], true))
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await refresh();
    expect(tree.expanded.has('src')).toBe(true);
    await toggle('src');
    await act(async () => finish(listing(['src/deep'], ['src/deep/file.ts'])));
    expect(paths()).toEqual(['src']);
  });

  it('keeps a selection pending until the watcher supplies its new parent', async () => {
    await render(null);
    await render('src/new/first.ts');
    bridge.invoke.mockResolvedValueOnce(listing(['src', 'src/new'], ['src/file.ts'], true))
      .mockResolvedValueOnce(listing([], ['src/new/first.ts']));
    await refresh();
    expect(paths()).toContain('src/new/first.ts');
    await toggle('src');
    expect(paths()).toEqual(['src']);
  });

  it('forgets a pending selection when the user collapses its ancestor', async () => {
    await render('src/new/first.ts');
    await toggle('src');
    bridge.invoke.mockResolvedValue(listing(['src', 'src/new'], ['src/new/first.ts']));
    await refresh();
    expect(paths()).toEqual(['src']);
  });
});
