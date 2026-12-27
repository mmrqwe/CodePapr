import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspaceProjectGraph } from '@codepapr/core';
import {
  createLspProjectGraphEnhancer, enrichWorkspaceProjectGraph, LSP_BATCH_ENRICH_DEADLINE_MS,
} from './workspaceGraphEnrichment';
import { globalLspPool, normalizeProjectMapDocumentSymbols, resolveProjectMapSymbolOverrides } from './workspaceProjectMapLsp';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke: rpc }));

const symbols = [{ name: 'Sub', kind: 'class', signature: 'class Sub', line: 1, exported: true }];
const sub = { content: 'class Sub {}', bytes: 12 };
const contents = { 'src\\Sub.ts': sub, 'src/Base.ts': { content: 'class Base {}', bytes: 13 } };
function fixture() {
  return buildWorkspaceProjectGraph({
    root: '.', tree: '', files: [
      { path: 'src/Sub.ts', language: 'TypeScript', bytes: 12, symbols },
      { path: 'src/Base.ts', language: 'TypeScript', bytes: 13,
        symbols: [{ ...symbols[0], name: 'Base', signature: 'class Base' }] },
    ],
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  rpc.mockReset().mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rpc.mockResolvedValue(undefined);
  await globalLspPool.closeAll();
});

describe('graph LSP lifetime', () => {
  it.each(['timeout', 'cancel'])('releases and stops dispatch on %s even when IPC never resolves', async mode => {
    const graph = fixture();
    const controller = new AbortController();
    const release = vi.spyOn(globalLspPool, 'release');
    let reject!: (error: Error) => void;
    rpc.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
    const work = enrichWorkspaceProjectGraph(graph, contents, 1, 8, '/proj', controller.signal);
    await vi.advanceTimersByTimeAsync(5);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    if (mode === 'cancel') controller.abort();
    else await vi.advanceTimersByTimeAsync(LSP_BATCH_ENRICH_DEADLINE_MS);
    expect(await work).toBe(graph);
    expect(release).toHaveBeenCalledOnce();
    expect(rpc).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    reject(new Error('late rejection'));
    rpc.mockResolvedValueOnce([{ path: 'src/Sub.ts', references: [], inheritance: [] }]);
    const newGraph = await enrichWorkspaceProjectGraph(graph, { 'src/Sub.ts': sub }, 1, 8, '/proj');
    expect(newGraph.summary.lspEnhanced).toBe(true);
  });

  it('shares one invocation for references and inheritance and checks the returned source', async () => {
    rpc.mockResolvedValueOnce([
      { path: 'wrong.ts', references: [], inheritance: [] },
      {
        path: 'src\\Sub.ts', references: [{ uri: 'file:///proj/src/Base.ts', fromSymbol: 'Sub', line: 0, character: 0 }],
        inheritance: [{ fromSymbol: 'Sub', toSymbol: 'Base', kind: 'extends' }],
      },
    ]);
    const result = await enrichWorkspaceProjectGraph(fixture(), { 'src\\Sub.ts': sub }, 2, 8, '/proj');
    expect(result.summary).toMatchObject({ extends: 1, imports: 1, lspEnhanced: true });
    expect(rpc).toHaveBeenCalledOnce();
    expect(rpc.mock.calls[0][1].files[0].symbols[0]).toEqual({ name: 'Sub', line: 0, character: 6, kind: 'class' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([{ available: false }, { error: 'unavailable' }, { path: 'other.ts' }])(
    'does not label unusable results as LSP enhanced (%o)', async failure => {
      rpc.mockResolvedValue([{ path: 'src/Sub.ts', references: [], inheritance: [], ...failure }]);
      const graph = fixture();
      expect(await enrichWorkspaceProjectGraph(graph, { 'src/Sub.ts': sub }, 2, 8, '/proj')).toBe(graph);
      expect(graph.summary.lspEnhanced).toBe(false);
    });

  it('uses UTF-16 selection columns, Unicode boundaries and skips invalid positions', async () => {
    const path = 'src/文件.ts';
    const line = '/* 😀 */ const 夏河 = 河();';
    const content = line + '\r\nconst 名 = 名();';
    rpc.mockResolvedValueOnce([{ path, references: [], inheritance: [] }]);
    const enhancer = createLspProjectGraphEnhancer({ [path]: { content, bytes: 55 } }, '/proj');
    await enhancer.enhanceReferences(path, content, [
      { name: '河', kind: 'function', line: 1 },
      { name: '名', kind: 'function', line: 2, character: 10 },
      { name: '', kind: 'class', line: 1 },
      { name: 'missing', kind: 'class', line: 1 },
      { name: '名', kind: 'class', line: 3 },
    ]);
    expect(rpc.mock.calls[0][1].files[0].symbols).toEqual([
      { name: '河', kind: 'function', line: 0, character: line.lastIndexOf('河') },
      { name: '名', kind: 'function', line: 1, character: 10 },
    ]);
  });
});

describe('document symbols', () => {
  it('cancels an active batch without starting another or accepting a late response', async () => {
    const files = Object.fromEntries(Array.from({ length: 83 }, (_, n) => [String(n) + '.ts', sub]));
    const controller = new AbortController();
    let finish!: (value: unknown) => void;
    rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const job = resolveProjectMapSymbolOverrides('/proj', files, 12, 1, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort();
    const result = await job;
    expect(vi.getTimerCount()).toBe(0);
    finish([{ path: '0.ts', result: [] }]);
    await vi.advanceTimersByTimeAsync(10);
    expect(result).toEqual({});
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc.mock.calls[0][1].files).toHaveLength(40);
  });

  it('ignores unrelated, malformed and builtin results and accepts a real empty response', async () => {
    rpc.mockResolvedValueOnce([
      { path: 'unrelated.ts', result: [] },
      { path: 'parser.ts', builtin: true, result: [] },
      { path: 'invalid.ts', result: [null, 'x'] },
      { path: 'empty.ts', result: [] },
      { path: 'src/Sub.ts', result: [{ name: 'Sub', detail: 12, kind: 5, selectionRange: { start: { line: 3, character: 9 } } }] },
    ]);
    const result = await resolveProjectMapSymbolOverrides('/proj',
      { 'invalid.ts': sub, 'empty.ts': sub, 'parser.ts': sub, 'src/Sub.ts': sub }, 4);
    expect(result).toEqual({
      'empty.ts': [],
      'src/Sub.ts': [expect.objectContaining({ name: 'Sub', signature: 'Sub', line: 4, character: 9 })],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers TS heritage and arrows from the same source without overriding LSP positions', async () => {
    const content = [
      'class Internal {}', 'export class Box extends Internal {}',
      'export const factory = async <T>(value: T) => value;',
    ].join('\n');
    function item(name: string, kind: number, line: number, character: number, end: number) {
      return { name, kind, selectionRange: { start: { line, character } }, range: { end: { line, character: end } } };
    }
    rpc.mockResolvedValueOnce([{ path: 'box.ts', result: [
      item('Internal', 5, 0, 6, 17), item('Box', 5, 1, 13, 36), item('factory', 14, 2, 13, 50),
    ] }]);
    const result = await resolveProjectMapSymbolOverrides('/proj',
      { 'box.ts': { content, bytes: content.length } }, 10);
    expect(result['box.ts']).toMatchObject([
      { name: 'Internal', exported: false, line: 1, character: 6 },
      { name: 'Box', signature: 'export class Box extends Internal', exported: true, endLine: 2, endCharacter: 36 },
      { name: 'factory', kind: 'function', async: true, line: 3, character: 13, endCharacter: 50 },
    ]);
  });

  it('also splits symbol requests by source size and isolates oversized entries', async () => {
    const files = Object.fromEntries([1, 2, 3, 5, 1, 1].map((size, i) =>
      [i + '.ts', { content: 'x', bytes: size * 1_000_000 }]));
    rpc.mockResolvedValue([]);
    await resolveProjectMapSymbolOverrides('/proj', files, 10, 1);
    expect(rpc.mock.calls.map(([, args]) => args.files.map((f: { path: string }) => f.path))).toEqual([
      ['0.ts', '1.ts'], ['2.ts'], ['3.ts'], ['4.ts', '5.ts'],
    ]);
  });

  it('keeps symbol order and container names in deep trees without recursion', () => {
    let tree: unknown[] = [{ name: 'open', kind: 6 }];
    for (let i = 0; i < 8000; i++) tree = [{ name: 'C' + i, kind: 5, children: tree }];
    const flat = normalizeProjectMapDocumentSymbols(tree, 9000);
    expect(flat).toHaveLength(8001);
    expect(flat.at(-1)).toMatchObject({ signature: 'C0.open', containerName: 'C0' });
  });
});

describe('connection lifetime', () => {
  it('holds a shared lease across language aliases and asks the host to evict only idle families', async () => {
    const first = await globalLspPool.acquire('typescript', '/example');
    const second = await globalLspPool.acquire('javascriptreact', '/example');
    globalLspPool.release(first);
    for (let i = 0; i < 10; i++) {
      const handle = await globalLspPool.acquire('typescript', '/idle' + i);
      globalLspPool.release(handle);
    }
    expect(first).toBe(second);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('lsp_stop_server',
      { languageId: 'typescript', workspacePath: '/idle0', onlyIfIdle: true });
    globalLspPool.release(second);
  });

  it('does not block unrelated work while an eviction is pending', async () => {
    for (let i = 0; i < 10; i++) {
      const handle = await globalLspPool.acquire('typescript', '/old' + i);
      globalLspPool.release(handle);
    }
    let finish!: () => void;
    rpc.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    rpc.mockResolvedValueOnce([{ path: 'a.ts', result: [] }]);
    const work = resolveProjectMapSymbolOverrides('/new', { 'a.ts': sub }, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(rpc.mock.calls.map(args => args[0])).toEqual(['lsp_stop_server', 'lsp_batch_symbols']);
    expect(await work).toEqual({ 'a.ts': [] });
    finish();
  });

  it('keeps connections opened during shutdown even when the same workspace reopens', async () => {
    await globalLspPool.acquire('cpp', '/example');
    await globalLspPool.acquire('java', '/elsewhere');
    let finish!: () => void;
    rpc.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    const closing = globalLspPool.closeAll();
    const reopened = await globalLspPool.acquire('cpp', '/example');
    finish();
    await closing;
    expect(await globalLspPool.acquire('c', '/example')).toBe(reopened);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
