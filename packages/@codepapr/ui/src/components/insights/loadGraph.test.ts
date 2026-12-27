import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256 } from '@codepapr/common';
import { loadGraph } from './loadGraph';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: rpc }));

type Request = Parameters<typeof loadGraph>[0];
const entry = { name: 'src.ts', path: 'src.ts', isDir: false, bytes: 24, mtimeMs: 456 };
function inputs(overrides: Partial<Request> = {}): Request {
  return {
    workspacePath: '/fixture', initial: [entry], truncated: false, refresh: false,
    signal: new AbortController().signal, report: vi.fn(), readError: 'No readable sources',
    limits: {
      insightMaxDepth: 4, insightMaxFileBytes: 1000, insightMaxSourceFiles: 20,
      insightMaxEdges: 300, insightMaxTreeEntries: 200, insightMaxSymbols: 20, disabledFamilies: 'typescript',
    },
    ...overrides,
  };
}

let cache: string | null;
let source: string;
let omitDigest: boolean;
let invalidDigest: boolean;
function calls(name: string) { return rpc.mock.calls.filter(([cmd]) => cmd === name); }

beforeEach(() => {
  cache = null;
  source = 'export function foo() {}';
  omitDigest = false;
  invalidDigest = false;
  rpc.mockReset().mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    switch (cmd) {
      case 'load_projectgraph_cache': return cache;
      case 'save_projectgraph_cache':
        cache = args.cacheData as string;
        return;
      case 'list_workspace_files': return { entries: [entry], truncated: false };
      case 'read_text_files_batch':
        return [{
          path: entry.path, bytes: source.length, content: args.digestOnly ? '' : source,
          truncated: !!args.digestOnly && invalidDigest,
          digest: omitDigest ? undefined : sha256(source),
        }];
      default: throw new Error('Unexpected command ' + cmd);
    }
  });
});

describe('project graph reuse', () => {
  it('verifies the selected bytes without transferring bodies or running Git on a hit', async () => {
    const before = await loadGraph(inputs());
    expect(before?.files[0].symbols[0].name).toBe('foo');
    expect(cache).not.toContain(source);
    const next = inputs();
    expect(await loadGraph(next)).toEqual(before);
    expect(next.report).toHaveBeenCalledTimes(1);
    expect(calls('read_text_files_batch').map(([, args]) => args.digestOnly)).toEqual([undefined, true]);
    expect(calls('save_projectgraph_cache')).toHaveLength(1);
    expect(calls('run_workspace_command')).toHaveLength(0);
  });

  it('detects a same-length external edit with the same timestamp, even without a repository', async () => {
    await loadGraph(inputs());
    source = source.replace('foo', 'bar');
    expect(source.length).toBe(entry.bytes);
    const next = await loadGraph(inputs());
    expect(next?.files[0].symbols[0].name).toBe('bar');
    expect(calls('save_projectgraph_cache')).toHaveLength(2);
    expect(calls('read_text_files_batch')).toHaveLength(3);
  });

  it('invalidates when a previously partial listing becomes complete', async () => {
    const one = await loadGraph(inputs({ truncated: true }));
    const two = await loadGraph(inputs());
    expect(one?.truncated).toBe(true);
    expect(two?.truncated).toBe(false);
    expect(calls('save_projectgraph_cache')).toHaveLength(2);
    expect(calls('read_text_files_batch')).toHaveLength(2);
  });

  it('rebuilds old or unverifiable caches and never accepts a matching prefix after clipping', async () => {
    omitDigest = true;
    await loadGraph(inputs());
    expect(JSON.parse(cache!).sourceKey).toBeUndefined();
    omitDigest = false;
    await loadGraph(inputs());
    const parsed = JSON.parse(cache!);
    expect(parsed.sourceKey).toHaveLength(64);
    cache = JSON.stringify({ ...parsed, cacheKey: parsed.cacheKey.replace(/^graph-v5/, 'graph-v4') });
    await loadGraph(inputs());
    invalidDigest = true;
    await loadGraph(inputs());
    expect(calls('save_projectgraph_cache')).toHaveLength(4);
  });

  it.each(['load_projectgraph_cache', 'read_text_files_batch', 'list_workspace_files'])(
    'abandons pending %s on cancellation without fallback reads or writes', async target => {
      const controller = new AbortController();
      const original = rpc.getMockImplementation()!;
      let ready!: () => void;
      const waiting = new Promise<void>(resolve => { ready = resolve; });
      let fail!: (error: Error) => void;
      rpc.mockImplementation((cmd, args) => {
        if (cmd !== target) return original(cmd, args);
        ready();
        return new Promise((_, reject) => { fail = reject; });
      });
      const pending = loadGraph(inputs({ signal: controller.signal, refresh: target === 'list_workspace_files' }));
      await waiting;
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      fail(new Error('late IPC failure'));
      expect(calls('read_text_file')).toHaveLength(0);
      expect(calls('save_projectgraph_cache')).toHaveLength(0);
    });
});
