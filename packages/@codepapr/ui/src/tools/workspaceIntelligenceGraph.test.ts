import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@codepapr/core';
import { createWorkspaceToolContext } from './workspaceToolContext';
import { registerWorkspaceGraphLspTools } from './workspaceGraphLspTools';
import { registerWorkspaceTools } from './workspaceTools';
import { resolveProjectMapSymbolOverrides } from './workspaceProjectMapLsp';
import { enrichWorkspaceProjectGraph } from './workspaceToolUtils';
import { buildWorkspaceProjectGraph } from './workspaceProjectGraphShared';
import type { ProjectGraphWorkerRequest } from '../workers/projectGraphWorkerProtocol';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./workspaceProjectMapLsp', () => ({ resolveProjectMapSymbolOverrides: vi.fn(async () => ({})) }));
vi.mock('./workspaceToolUtils', async (importOriginal) => ({
  ...await importOriginal<typeof import('./workspaceToolUtils')>(),
  enrichWorkspaceProjectGraph: vi.fn(async (graph) => graph),
}));

const listing = (root: string, count = 0) => ({
  root,
  entries: Array.from({ length: count }, (_, i) => {
    const path = 'module' + i + '.py';
    return { name: path, path, bytes: 20, isDir: false };
  }),
  truncated: false,
});

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  const registry = new ToolRegistry();
  const ctx = createWorkspaceToolContext({ registry, workspacePath: '/ws', options: {} });
  registerWorkspaceGraphLspTools(ctx);
  return ctx;
}

// The native symbols/resolve adapter uses zero-based lines. Tree-sitter
// supplies nesting but leaves the generic exported flag false.
function mockSources(sources: Record<string, string>, symbols: Record<string, Array<{
  name: string; kind: number; line: number; containerName?: string;
}>>) {
  const entries = Object.entries(sources).map(([path, content]) => ({
    name: path.split('/').at(-1), path, bytes: content.length, isDir: false,
  }));
  invoke.mockImplementation(async (command: string, args: { path: string; relativePaths: string[] }) => {
    if (command === 'list_workspace_files') return { entries, root: '.', truncated: false };
    if (command === 'read_text_files_batch') {
      return args.relativePaths.map((path) => ({ path, content: sources[path], bytes: sources[path].length }));
    }
    if (command === 'resolve_symbols') {
      return symbols[args.path]?.map((s) => ({
        signature: sources[args.path].split('\n')[s.line].replace(/^export (?:default )?/, ''),
        containerName: null, symbolSource: 'ast', exported: false, ...s,
      }));
    }
    throw new Error('unexpected ' + command);
  });
}

function nativeGraph(...args: Parameters<typeof mockSources>) {
  mockSources(...args);
  return setup().buildIntelligenceProjectGraph({});
}

beforeEach(() => {
  invoke.mockReset();
  vi.clearAllMocks();
});

describe('graph generate_tests', () => {
  function tools() {
    const registry = new ToolRegistry();
    registerWorkspaceTools(registry, '/ws');
    return (options: Record<string, unknown> = {}) => registry.execute('graph', { action: 'generate_tests', ...options });
  }

  it('filters the real graph before limiting generated test suggestions and never writes', async () => {
    const source = Array.from({ length: 24 }, (_, i) => 'export function read' + i + '(){}').join('\n');
    mockSources({ 'src/api.ts': source, 'src/second.ts': 'export default async function boot(){}' }, {});
    const run = tools();
    const all = await run() as { tests: unknown[]; summary: string };
    expect(all.tests).toHaveLength(20);
    expect(all.summary).toMatch(/20.*25.*截断/);
    await expect(run({ paths: ['src/second.ts'], symbolName: 'boot', limit: 1 })).resolves.toMatchObject({
      tests: [{ fileName: 'src/second.test.ts', content: expect.stringContaining('import boot from') }],
    });
    await expect(run({ paths: ['src/api.ts'], symbolName: 'boot' })).resolves.toMatchObject({ tests: [] });
    expect(invoke.mock.calls.map(([c]) => c)).toEqual(['list_workspace_files', 'read_text_files_batch']);
  });

  it('uses a legal local name for an anonymous default export from the TypeScript AST', async () => {
    mockSources({ 'src/start.ts': 'export default async function (value: number) { return value; }' }, {});
    const output = await tools()() as { tests: Array<{ content: string }> };
    expect(output.tests[0].content).toContain('import subject from "./start"');
    expect(output.tests[0].content).toContain('await subject(value)');
  });

  it.each([
    { paths: [] }, { paths: [''] }, { paths: 'wrong' }, { symbolName: ' ' },
    { symbolId: 8 }, { language: false }, { limit: 0 }, { limit: 51 }, { limit: 1.5 },
  ])('rejects malformed filters before scanning the workspace (%j)', async (args) => {
    await expect(tools()(args)).rejects.toThrow(/paths|symbolName|symbolId|language|limit/);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('workspace intelligence graph', () => {
  it('links top-level Python functions while retaining native method ownership', async () => {
    const graph = await nativeGraph({
      'main.py': 'from helper import worker as w\ndef run():\n    w.work()\n    w.task()\n    w._local()',
      'helper/worker.py': 'def work(): pass\ndef _local(): pass\nclass Holder:\n    def task(self): pass',
    }, {
      'main.py': [{ name: 'run', kind: 12, line: 1 }],
      'helper/worker.py': [
        { name: 'work', kind: 12, line: 0 }, { name: '_local', kind: 12, line: 1 },
        { name: 'Holder', kind: 5, line: 2 }, { name: 'task', kind: 12, line: 3, containerName: 'Holder' },
      ],
    });
    expect(graph.nodes.find((n) => n.symbol?.name === 'task')?.symbol).toMatchObject({ containerName: 'Holder', exported: false });
    expect(graph.edges.filter((e) => e.kind === 'calls').map((e) => e.to)).toEqual([expect.stringContaining('::work:')]);
  });

  it('connects a Go package through its manifest without treating methods or private functions as exports', async () => {
    const graph = await nativeGraph({
      'go.mod': 'module example.test/app',
      'cmd/main.go': 'package main\nimport a "example.test/app/svc"\nfunc main(){ a.Work(); a.hidden(); a.Task() }',
      'svc/worker.go': 'package service\nfunc Work() {}\nfunc hidden() {}\nfunc (x Thing) Task() {}',
    }, {
      'cmd/main.go': [{ name: 'main', kind: 12, line: 2 }],
      'svc/worker.go': [
        { name: 'Work', kind: 12, line: 1 }, { name: 'hidden', kind: 12, line: 2 }, { name: 'Task', kind: 6, line: 3 },
      ],
    });
    expect(graph.summary).toMatchObject({ files: 2, imports: 1, calls: 1 });
    expect(graph.edges.find((e) => e.kind === 'calls')?.to).toContain('::Work:');
    expect(graph.nodes.find((n) => n.label === 'hidden')?.symbol?.exported).toBe(false);
  });

  it.each(['ts', 'js'])('resolves named and default exports in .%s without linking private same-name functions', async (ext) => {
    const main = 'main.' + ext;
    const mod = 'api.' + ext;
    const graph = await nativeGraph({
      [main]: 'import start, { work } from "./api";\nfunction run(){ start(); work(); }',
      [mod]: 'function local() {}\nexport default function boot() {}\nexport function work() {}',
      ['other.' + ext]: 'function work() {}',
    }, {
      [main]: [{ name: 'run', line: 1, kind: 12 }],
      [mod]: [
        { name: 'local', line: 0, kind: 12 },
        { name: 'boot', line: 1, kind: 12 },
        { name: 'work', line: 2, kind: 12 },
      ],
      ['other.' + ext]: [{ name: 'work', line: 0, kind: 12 }],
    });
    expect(graph.nodes.find((n) => n.label === 'local')?.symbol?.exported).toBe(false);
    const calls = graph.edges.filter((e) => e.kind === 'calls').map((e) => e.to).sort();
    expect(calls).toEqual([expect.stringContaining(mod + ':2:function::boot:'), expect.stringContaining(mod + ':3:function::work:')]);
    expect(invoke).not.toHaveBeenCalledWith('resolve_symbols', expect.objectContaining({ path: mod }));
  });

  it.each([true, false])('rejects stale builds without replacing a newer cache or removing an active build (old finishes first=%s)', async (oldFirst) => {
    const ctx = setup();
    const oldList = pending<ReturnType<typeof listing>>();
    const newList = pending<ReturnType<typeof listing>>();
    invoke.mockReturnValueOnce(oldList.promise).mockReturnValueOnce(newList.promise);
    const stale = ctx.buildIntelligenceProjectGraph({}).catch((err: Error) => err);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    ctx.notifyWorkspaceMutation(['src/main.ts']);
    const current = ctx.buildIntelligenceProjectGraph({});
    if (oldFirst) {
      oldList.resolve(listing('old'));
      await stale;
    } else {
      newList.resolve(listing('current'));
      await current;
    }
    const shared = ctx.buildIntelligenceProjectGraph({});
    oldList.resolve(listing('old'));
    newList.resolve(listing('current'));
    const graph = await current;
    expect(await shared).toBe(graph);
    expect(await ctx.buildIntelligenceProjectGraph({})).toBe(graph);
    expect(await stale).toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('cancels one tool caller immediately while keeping a shared reader and cache alive', async () => {
    const ctx = setup();
    const listed = pending<ReturnType<typeof listing>>();
    invoke.mockReturnValueOnce(listed.promise);
    const controller = new AbortController();
    const first = ctx.registry.execute('workspace_entrypoints', {}, { signal: controller.signal }).catch((err: Error) => err);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    const second = ctx.buildIntelligenceProjectGraph({});
    controller.abort();
    const outcome = await Promise.race([first, new Promise((resolve) => setTimeout(resolve, 50))]);
    listed.resolve(listing('kept'));
    expect(await second).toBe(await ctx.buildIntelligenceProjectGraph({}));
    expect(outcome).toMatchObject({ name: 'AbortError' });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('stops scheduling reads when the last caller aborts, and retries immediately', async () => {
    const ctx = setup();
    const controller = new AbortController();
    const read = pending<unknown[]>();
    invoke.mockResolvedValueOnce(listing('old', 90)).mockReturnValue(read.promise);
    const first = ctx.registry.execute('workspace_project_graph', {}, { signal: controller.signal }).catch((err: Error) => err);
    await vi.waitFor(() => expect(invoke.mock.calls.length).toBeGreaterThan(1));
    controller.abort();
    const launched = invoke.mock.calls.length;
    read.resolve([]);
    expect(await first).toMatchObject({ name: 'AbortError' });
    expect(launched).toBeLessThan(90);
    expect(invoke).toHaveBeenCalledTimes(launched);
    expect(resolveProjectMapSymbolOverrides).not.toHaveBeenCalled();
    invoke.mockResolvedValueOnce(listing('new'));
    expect((await ctx.buildIntelligenceProjectGraph({})).root).toBe('new');
  });

  it('does not cache a clipped source and forwards edge limits and cancellation to LSP', async () => {
    const ctx = setup();
    const source = { path: 'module0.py', content: 'def work(): pass', bytes: 16 };
    invoke.mockResolvedValueOnce(listing('project', 1)).mockResolvedValueOnce([{ ...source, truncated: true }])
      .mockResolvedValueOnce(listing('project', 1)).mockResolvedValueOnce([source]);
    const args = { maxEdges: 2 };
    expect((await ctx.buildIntelligenceProjectGraph(args)).truncated).toBe(true);
    const second = await ctx.buildIntelligenceProjectGraph(args);
    expect(second.truncated).toBe(false);
    expect(second.summary.symbols).toBe(1);
    expect(await ctx.buildIntelligenceProjectGraph(args)).toBe(second);
    expect(invoke.mock.calls.map(([name]) => name)).toEqual([
      'list_workspace_files', 'read_text_files_batch',
      'list_workspace_files', 'read_text_files_batch', 'resolve_symbols',
    ]);
    const symbolsSignal = vi.mocked(resolveProjectMapSymbolOverrides).mock.calls.at(-1)?.[4];
    const calls = vi.mocked(enrichWorkspaceProjectGraph).mock.calls;
    expect(symbolsSignal).toBe(calls.at(-1)?.[5]);
    expect(calls.at(-1)?.[5]).toMatchObject({ aborted: false });
    expect(calls.at(-1)?.[6]).toBe(2);
  });

  it('limits host calls for fallback symbols and stops dispatching more after cancellation', async () => {
    const ctx = setup();
    const controller = new AbortController();
    const symbolReply = pending<unknown[]>();
    const source = listing('project', 24);
    const symbolCalls = () => invoke.mock.calls.filter(([command]) => command === 'resolve_symbols').length;
    invoke.mockImplementation(async (command: string) => {
      if (command === 'list_workspace_files') return source;
      if (command === 'read_text_files_batch') {
        return source.entries.map(({ path }) => ({ path, bytes: 16, content: 'def work(): pass' }));
      }
      return symbolReply.promise;
    });
    const result = ctx.registry.execute('workspace_project_graph', {}, { signal: controller.signal }).catch((e: Error) => e);
    await vi.waitFor(() => expect(symbolCalls()).toBeGreaterThan(0));
    const active = symbolCalls();
    controller.abort();
    symbolReply.resolve([]);
    expect(await result).toMatchObject({ name: 'AbortError' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(active).toBe(8);
    expect(symbolCalls()).toBe(active);
    expect(enrichWorkspaceProjectGraph).not.toHaveBeenCalled();
  });
});

describe('tool graph worker', () => {
  const sources = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [
    'src/a' + i + '.ts',
    '// ' + 'a'.repeat(50_000) + '\n' + (i === 0 ? 'export default function boot(){}'
      : 'import start from "./a0";\nexport function run' + i + '(){ start(); }'),
  ]));
  function workerHost() {
    const worker = {
      postMessage: vi.fn<(request: ProjectGraphWorkerRequest) => void>(),
      terminate: vi.fn(),
      onmessage: vi.fn(),
    };
    vi.stubGlobal('Worker', class { constructor() { return worker; } });
    return worker;
  }
  afterEach(() => vi.unstubAllGlobals());

  it('uses a completed symbol map for large inputs with the same cross-file edges as the no-worker fallback', async () => {
    vi.stubGlobal('Worker', undefined);
    const local = await nativeGraph(sources, {});
    expect(local.summary.calls).toBe(19);
    const worker = workerHost();
    const pending = nativeGraph(sources, {});
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    const [request] = worker.postMessage.mock.calls[0];
    if (request.type !== 'from-map') throw new Error('Expected an existing project map');
    const graph = buildWorkspaceProjectGraph(structuredClone(request.projectGraphParams));
    worker.onmessage({ data: { type: 'result', projectGraph: graph } });
    expect(await pending).toEqual(local);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('terminates the shared worker on invalidation and discards a late result', async () => {
    const worker = workerHost();
    const ctx = setup();
    mockSources(sources, {});
    const pending = ctx.buildIntelligenceProjectGraph({}).catch((e: Error) => e);
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
    ctx.notifyWorkspaceMutation(['src/a0.ts']);
    expect(await pending).toMatchObject({ name: 'AbortError' });
    expect(worker.terminate).toHaveBeenCalledOnce();
    worker.onmessage({ data: { type: 'result', projectGraph: { root: 'stale' } } });
    expect(enrichWorkspaceProjectGraph).not.toHaveBeenCalled();
    mockSources({ 'new.ts': 'export function updated(){}' }, {});
    const next = await ctx.buildIntelligenceProjectGraph({});
    expect(next.files.map((f) => f.path)).toEqual(['new.ts']);
    expect(worker.postMessage).toHaveBeenCalledOnce();
  });
});
