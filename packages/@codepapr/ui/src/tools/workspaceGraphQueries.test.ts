import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, truncateToolOutput } from '@codepapr/core';
import { registerWorkspaceTools } from './workspaceTools';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('./workspaceProjectMapLsp', () => ({ resolveProjectMapSymbolOverrides: vi.fn(async () => ({})) }));
vi.mock('./workspaceToolUtils', async (importOriginal) => ({
  ...await importOriginal<typeof import('./workspaceToolUtils')>(),
  enrichWorkspaceProjectGraph: vi.fn(async (graph) => graph),
}));

const files: Record<string, string> = {
  'main.ts': 'import { run } from "./src/api";\nexport function main(){ run(); }',
  'src/api.ts': 'export function run() {}',
  'src/item.ts': 'export interface Item {}',
  'model.ts': 'import { Item } from "./src/item";\nexport class Model implements Item {}',
  'src-more/api.ts': 'export function run() {}',
  'other/src/api.ts': 'export function run() {}',
};

function tools(graphOutputChars?: number) {
  const registry = new ToolRegistry();
  registerWorkspaceTools(registry, '/ws', undefined, undefined, { graphOutputChars });
  return (action: string, relativePath: string, options = {}) => registry.execute('graph', { action, relativePath, ...options });
}

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, args: {relativePath?: string; relativePaths: string[]}) => {
    if (command === 'list_workspace_files') {
      const dir = args.relativePath;
      if (dir && files[dir]) throw new Error('列出文件需要传入目录路径');
      const paths = Object.keys(files).filter((path) => !dir || path.startsWith(dir + '/'));
      const entries = paths.map((path) => ({ path, name: path.slice(path.lastIndexOf('/') + 1), bytes: files[path].length, isDir: false }));
      return { entries, root: dir ?? '', truncated: false };
    }
    if (command === 'read_text_files_batch') {
      return args.relativePaths.map((path) => ({ path, content: files[path], bytes: files[path].length }));
    }
    if (command === 'check_external_path') throw new Error('external check');
    throw new Error('unexpected ' + command);
  });
});

describe('graph file queries', () => {
  it('fits a small configured model budget without mutating the graph used by the next tool', async () => {
    const run = tools(1_000);
    const full = await run('full', '');
    const frozen = await truncateToolOutput(full, 'graph', { interceptChars: 1_000, middleKeepChars: 1_000 });
    expect(frozen.truncated).toBe(false);
    const result = JSON.parse(frozen.content);
    expect(result).toMatchObject({ truncated: true, summary: { files: 6, truncated: true } });
    expect(result.nodes.length).toBeGreaterThan(0);
    await expect(run('impact', 'src/api.ts')).resolves.toMatchObject({ impactedFiles: ['main.ts'] });
  });

  it('routes overview separately from the full semantic graph', async () => {
    const run = tools();
    const overview = await run('overview', '') as { nodes: { kind: string }[] };
    expect(overview.nodes.every((node) => node.kind === 'file')).toBe(true);
    const full = await run('full', '') as { nodes: { kind: string }[] };
    expect(full.nodes.some((node) => node.kind === 'symbol')).toBe(true);
    expect(invoke.mock.calls.filter(([c]) => c === 'list_workspace_files')).toHaveLength(1);
  });

  it('keeps whole test suggestions and a usable summary within the configured character budget', async () => {
    const run = tools(1_000);
    const generated = await run('generate_tests', '');
    const frozen = await truncateToolOutput(generated, 'graph', { interceptChars: 1_000, middleKeepChars: 1_000 });
    expect(frozen.truncated).toBe(false);
    expect(frozen.content.length).toBeLessThanOrEqual(1_000);
    const parsed = JSON.parse(frozen.content);
    expect(parsed.summary).toMatch(/\/4.*截断/);
    expect(parsed.tests.length).toBeGreaterThan(0);
    expect(parsed.tests[0].content).toMatch(/\}\);\n$/);
  });

  it('keeps an exact file or directory filter separate from the graph root', async () => {
    const run = tools();
    for (const path of ['src/api.ts', '.\\src\\api.ts', 'src']) {
      await expect(run('lookup', path, { query: 'run' })).resolves.toMatchObject({
        total: 1, matches: [{ path: 'src/api.ts' }],
      });
    }
    expect(invoke.mock.calls.filter(([command]) => command === 'list_workspace_files')).toHaveLength(1);
  });

  it('finds callers across folders using only a seed file', async () => {
    const run = tools();
    await expect(run('dependency', 'src/api.ts', { direction: 'incoming' })).resolves.toMatchObject({
      available: true,
      edges: expect.arrayContaining([expect.objectContaining({ from: 'file:main.ts', to: 'file:src/api.ts' })]),
    });
    await expect(run('impact', 'src/api.ts')).resolves.toMatchObject({
      available: true, impactedFiles: ['main.ts'],
    });
    await expect(run('smart_context', 'src/api.ts', { query: 'run' })).resolves.toMatchObject({
      relevantSymbols: [{ path: 'src/api.ts' }], relevantFiles: ['main.ts', 'src/api.ts'],
    });
    await expect(run('implementations', 'src/item.ts', { symbolName: 'Item' })).resolves.toMatchObject({
      available: true, implementations: [{ path: 'model.ts' }],
    });
  });

  it.each(['full', 'overview'])('preserves the requested directory for %s', async (action) => {
    await tools()(action, 'src');
    expect(invoke).toHaveBeenCalledWith('list_workspace_files', expect.objectContaining({ relativePath: 'src' }));
    expect(invoke).toHaveBeenCalledWith('read_text_files_batch', expect.objectContaining({ relativePaths: ['src/api.ts', 'src/item.ts'] }));
  });

  it('keeps external query approval on the original path even with a warm project cache', async () => {
    const run = tools();
    await run('full', '');
    invoke.mockClear();
    await expect(run('impact', '/elsewhere/demo.ts')).rejects.toThrow('external check');
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      'check_external_path', expect.objectContaining({ rawPath: '/elsewhere/demo.ts' }),
    );
  });
});
