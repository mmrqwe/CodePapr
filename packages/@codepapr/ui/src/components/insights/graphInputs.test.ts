import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings } from '../../store/internals/settingsNormalizer';
import { graphEntries, graphLimits, hasDeeperFiles, readGraphSources } from './graphInputs';
import { buildGraph } from '../../workers/buildGraph';
import type { ProjectGraphWorkerBuildRequest } from '../../workers/projectGraphWorkerProtocol';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const file = (path: string) => ({ path, name: path.split('/').at(-1)!, bytes: 20, isDir: false });
const folder = { ...file('a/b/c/d/e/f/g'), isDir: true, hasChildren: true };
const deep = file(folder.path + '/deep.ts');
const params = { entries: [], fileContents: {}, symbolOverrides: {} };
const build: ProjectGraphWorkerBuildRequest = {
  type: 'build', projectGraphParams: { ...params, maxEdges: 5 },
  projectMapParams: { ...params, maxTreeEntries: 10, maxStubsPerFile: 12, truncated: false },
};

beforeEach(() => { invoke.mockReset(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('project graph inputs', () => {
  it('honors depth settings and finds files below unexpanded explorer rows', async () => {
    expect(graphLimits(normalizeSettings({ projectGraphMaxDepth: 0 })).insightMaxDepth).toBe(20);
    expect(hasDeeperFiles([folder], 8)).toBe(true);
    expect(hasDeeperFiles([folder], 6)).toBe(false);
    invoke.mockResolvedValue({ entries: [folder, deep], truncated: true });
    const result = await graphEntries('/ws', [folder], 8, false);
    expect(invoke).toHaveBeenCalledWith('list_workspace_files', { workspacePath: '/ws', maxDepth: 8 });
    expect(result).toEqual({ entries: [folder, deep], truncated: true });
    const limited = await graphEntries('/ws', [file('src/a.ts'), folder, deep], 1, false);
    expect(limited.entries.map((n) => n.path)).toEqual(['src/a.ts']);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('skips disabled language families only for LSP, and counts missing or oversized files', async () => {
    invoke.mockResolvedValue([
      { path: 'main.tsx', bytes: 20, content: 'export const x = 1' },
      { path: 'code.py', bytes: 3, content: 'x=1' },
      { path: 'huge.ts', bytes: 21, content: '// oversized' },
    ]);
    const limits = graphLimits(normalizeSettings({ projectGraphMaxFileBytes: 20, lspDisabledFamilies: ['typescript'] }));
    const result = await readGraphSources('/ws', ['main.tsx', 'code.py', 'absent.ts', 'huge.ts'].map(file),
      limits, new AbortController().signal);
    expect(result.truncated).toBe(true);
    expect(result.read).toBe(2);
    expect(result.requested).toBe(4);
    expect(Object.keys(result.fileContents)).toEqual(['main.tsx', 'code.py']);
    expect(Object.keys(result.lspContents)).toEqual(['code.py']);
  });

  it('limits read concurrency and body bytes and preserves priority when responses are reordered', async () => {
    const pending: Array<() => void> = [];
    const entries = Array.from({ length: 11 }, (_, i) =>
      ({ ...file('file' + String(i).padStart(2, '0') + '.ts'), bytes: 1_500_000 }));
    let active = 0;
    let peak = 0;
    invoke.mockImplementation((_command, { relativePaths }: { relativePaths: string[] }) =>
      new Promise((resolve) => {
        peak = Math.max(peak, ++active);
        const finish = () => {
          active--;
          resolve([...relativePaths].reverse().concat('unrelated.ts').map(path =>
            ({ path, bytes: 3, content: 'abc', digest: path })));
        };
        if (pending.length < 3) pending.push(finish);
        else finish();
      }));
    const job = readGraphSources('/ws', entries, {
      insightMaxFileBytes: 2_000_000, insightMaxSourceFiles: 100,
    }, new AbortController().signal);
    expect(pending).toHaveLength(3);
    pending.reverse().forEach(finish => finish());
    const result = await job;
    expect(peak).toBe(3);
    expect(invoke.mock.calls.map(([, a]) => a.relativePaths.length)).toEqual([2, 2, 2, 2, 2, 1]);
    expect(result).toMatchObject({ truncated: false, requested: 11, read: 11 });
    expect(Object.keys(result.fileContents)).toEqual(entries.map(e => e.path));
  });

  it('stops between batches on cancel without launching fallback reads', async () => {
    const controller = new AbortController();
    invoke.mockImplementation(async () => {
      controller.abort();
      throw new Error('batch unavailable');
    });
    const files = Array.from({ length: 50 }, (_, i) => file('test' + i + '.ts'));
    await expect(readGraphSources('/ws', files, graphLimits(normalizeSettings()), controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('uses the configured source size even above the default, and drops legacy clipped single reads', async () => {
    const entries = [{ ...file('main.ts'), bytes: 140_000 }, file('other.ts')];
    invoke.mockRejectedValueOnce(new Error('no batch'))
      .mockResolvedValueOnce({ content: 'let x = 0', bytes: 9 })
      .mockResolvedValueOnce({ content: 'prefix', bytes: 6, truncatedByBytes: true });
    const limits = graphLimits(normalizeSettings({ projectGraphMaxFileBytes: 150_000 }));
    const result = await readGraphSources('/ws', entries, limits, new AbortController().signal);
    expect(result.requested).toBe(2);
    expect(Object.keys(result.fileContents)).toEqual(['main.ts']);
    expect(result.truncated).toBe(true);
  });

  it('includes only the closest module declarations as metadata for selected Go sources', async () => {
    const entries = ['go.mod', 'api/go.mod', 'api/cmd/main.go', 'tools/go.mod'].map(file);
    const source = { path: 'api/cmd/main.go', bytes: 20, content: 'package main' };
    const mod = { path: 'api/go.mod', bytes: 20, content: 'module site.test/api' };
    invoke.mockResolvedValue([source, mod]);
    const limits = graphLimits(normalizeSettings({ projectGraphMaxFiles: 1 }));
    const result = await readGraphSources('/ws', entries, limits, new AbortController().signal);
    expect(invoke.mock.calls[0][1].relativePaths).toEqual([source.path, mod.path]);
    expect(result).toMatchObject({ read: 1, requested: 1, truncated: false });
    expect(Object.keys(result.fileContents)).toEqual([source.path, mod.path]);
    expect(Object.keys(result.lspContents)).toEqual([source.path]);
    invoke.mockResolvedValueOnce([source]);
    const partial = await readGraphSources('/ws', entries, limits, new AbortController().signal);
    expect(partial).toMatchObject({ read: 1, requested: 1, truncated: true, cacheable: false });
  });

  it('falls back to individual reads, preserving the files that actually succeeded', async () => {
    invoke.mockRejectedValueOnce(new Error('no batch')).mockResolvedValueOnce({ content: 'x', bytes: 1 })
      .mockRejectedValueOnce(new Error('missing'));
    const result = await readGraphSources('/ws', ['a.ts', 'b.ts'].map(file),
      graphLimits(normalizeSettings()), new AbortController().signal);
    expect(result.truncated).toBe(true);
    expect(result.fileContents['a.ts'].content).toBe('x');
    expect(invoke).toHaveBeenCalledTimes(3);
  });
});

describe('project graph worker lifecycle', () => {
  function fakeWorker() {
    vi.useFakeTimers();
    const worker = { postMessage: vi.fn(), terminate: vi.fn() };
    vi.stubGlobal('Worker', class { constructor() { return worker; } });
    return worker;
  }

  it('terminates a stuck worker and never replays a timed-out build on the main thread', async () => {
    const worker = fakeWorker();
    const result = buildGraph(build, new AbortController().signal, vi.fn());
    vi.advanceTimersByTime(60_000);
    await expect(result).rejects.toThrow('timeout');
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears deadlines and workers when a workspace changes or the user cancels', async () => {
    const worker = fakeWorker();
    const controller = new AbortController();
    const result = buildGraph(build, controller.signal, vi.fn());
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
