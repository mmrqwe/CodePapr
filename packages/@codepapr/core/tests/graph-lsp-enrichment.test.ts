import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceProjectGraph, enrichProjectGraphEdges, type LspProjectGraphEnhancer } from '../src';

function fixture() {
  const files = ['Base', 'Sub', 'Entry'].map((name) => ({
    path: 'src/' + name + '.ts', language: 'TypeScript', bytes: 18,
    symbols: [{ name, kind: 'class', signature: 'class ' + name, line: 1, character: 6, exported: true }],
  }));
  const contents = Object.fromEntries(files.map(({path, symbols}) =>
    [path, { content: symbols[0].signature + ' {}' }]));
  const graph = buildWorkspaceProjectGraph({ root: '.', tree: '', files, fileContents: contents });
  return { graph, contents };
}

describe('edge enrichment', () => {
  it('reserves the symbol budget for eligible sources and preserves the UTF-16 selection', async () => {
    const { graph, contents } = fixture();
    const enhanceReferences = vi.fn(async () => []);
    const result = await enrichProjectGraphEdges(graph,
      { enhanceReferences, enhanceInheritance: async () => [] },
      { 'src\\Sub.ts': contents['src/Sub.ts'] }, 4, 1);
    expect(enhanceReferences).toHaveBeenCalledWith('src/Sub.ts', 'class Sub {}', [
      { name: 'Sub', kind: 'class', line: 1, character: 6 },
    ]);
    expect(result.summary.lspEnhanced).toBe(true);
  });

  it('keeps the original graph when there are no observations', async () => {
    const { graph, contents } = fixture();
    const fail = vi.fn(async () => { throw new Error('offline'); });
    const enhancer = { enhanceReferences: fail, enhanceInheritance: fail };
    expect(await enrichProjectGraphEdges(graph, enhancer, {})).toBe(graph);
    expect(await enrichProjectGraphEdges(graph, enhancer, contents, 1, 0)).toBe(graph);
    expect(await enrichProjectGraphEdges(graph, enhancer, contents, 1, 2, 0)).toBe(graph);
    expect(fail).not.toHaveBeenCalled();
    expect(await enrichProjectGraphEdges(graph, enhancer, contents)).toBe(graph);
    expect(fail).toHaveBeenCalled();
  });

  it('can collect inheritance when references fail and stops scheduling on cancellation', async () => {
    const { graph, contents } = fixture();
    const enhanceInheritance = vi.fn<LspProjectGraphEnhancer['enhanceInheritance']>(async (_file, _content, [source]) =>
      [{ fromSymbol: source.name, toSymbol: 'Base', kind: 'extends' as const }]);
    const result = await enrichProjectGraphEdges(graph, {
      enhanceReferences: async () => { throw new Error('unsupported'); },
      enhanceInheritance, isCancelled: () => enhanceInheritance.mock.calls.length > 0,
    }, { 'src/Sub.ts': contents['src/Sub.ts'], 'src/Entry.ts': contents['src/Entry.ts'] }, 1);
    expect(enhanceInheritance).toHaveBeenCalledTimes(1);
    expect(result.summary.extends).toBe(1);
    expect(result.summary.lspEnhanced).toBe(true);
    expect(graph.summary.extends).toBe(0);
  });

  it('uses a stable priority order for a tight edge budget regardless of IPC completion order', async () => {
    const { graph, contents } = fixture();
    let unblock!: () => void;
    const pending = new Promise<void>((resolve) => { unblock = resolve; });
    const enhancer: LspProjectGraphEnhancer = {
      enhanceReferences: async (file) => {
        if (file.endsWith('Base.ts')) await pending;
        else unblock();
        return [{ filePath: 'src/Entry.ts', line: 0, character: 0 }];
      },
      enhanceInheritance: async () => [],
    };
    const result = await enrichProjectGraphEdges(graph, enhancer, contents, 3, 3, 1);
    expect(result.edges.filter(edge => edge.kind === 'imports').map(edge => edge.to)).toEqual(['file:src/Base.ts']);
    expect(result.summary.truncated).toBe(true);
  });
});
