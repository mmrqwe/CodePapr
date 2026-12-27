import { describe, expect, it, vi } from 'vitest';
import { buildWorkspaceProjectGraph, extractStructuralSymbols, ToolRegistry } from '@codepapr/core';
import type { WorkspaceToolContext } from './workspaceToolContext';
import { registerWorkspaceGraphLspTools } from './workspaceGraphLspTools';

const sources: Record<string, string> = {
  'lib.ts': 'export function fn() { return 1 }\nexport function fns() {}\n\n// fn()\n',
  'main.ts': 'import {fn as run} from "./lib";\nexport function wrap() {\n  return run();\n}\nexport function entry() { return wrap() }',
  'other.ts': 'function fn() {}\nexport function other(){return fn()}',
  'one.ts': 'export function add() {} export function sub() { add() }',
  'chain.ts': 'function leaf() {}\nfunction middle() { leaf(); leaf() }\nfunction top(){ middle() }',
  'a.ts': 'interface Base {}\nclass A implements Base {}',
  'b.ts': 'interface Base {}\nclass B implements Base {}',
  'zh.ts': 'function 调用() {}\nfunction 测试(){ "😀"; 调用() }',
};

function setup(partial = false) {
  const graph = buildWorkspaceProjectGraph({
    root: '.', tree: '',
    files: Object.entries(sources).map(([path, content]) => ({
      path, bytes: content.length, language: 'typescript', symbols: extractStructuralSymbols(path, content),
    })),
    fileContents: Object.fromEntries(Object.entries(sources).map(([path, content]) => [path, { content }])),
  });
  const read = vi.fn(async ({ relativePath }: { relativePath: string }) => ({
    content: sources[relativePath], truncatedByBytes: partial,
  }));
  const query = vi.fn(async () => graph);
  const registry = new ToolRegistry();
  registerWorkspaceGraphLspTools({
    registry,
    workspace: () => '/work',
    getWorkspaceHost: () => ({ workspacePath: '/work', readTextFile: read }),
    resolveLanguageId: () => 'typescript',
    buildIntelligenceProjectGraph: query,
  } as unknown as WorkspaceToolContext);
  function call(name: string, relativePath: string, line: number, column?: number, includeDeclaration?: boolean) {
    return registry.execute('workspace_' + name, { relativePath, line, column, includeDeclaration });
  }
  return { registry, read, query, call };
}

describe('offline code navigation through the tool registry', () => {
  it('resolves the imported alias at a use site and avoids homonyms, substrings and its enclosing function', async () => {
    const { call } = setup();
    const declaration = { relativePath: 'lib.ts', line: 1, column: 17 };
    expect(await call('symbol_definition', 'main.ts', 3, 11)).toMatchObject({
      available: true, source: 'ast', locations: [declaration],
    });
    expect(await call('prepare_call_hierarchy', 'main.ts', 3, 11)).toMatchObject({
      items: [{ ...declaration, name: 'fn', kind: 'function' }],
    });
    expect(await call('symbol_definition', 'lib.ts', 1, 1)).toMatchObject({ locations: [declaration] });
    expect(await call('symbol_definition', 'lib.ts', 4, 4)).toMatchObject({ available: false, locations: [] });
    expect(await call('symbol_definition', 'lib.ts', 3)).toMatchObject({ available: false, locations: [] });
  });

  it('uses the cursor on the second declaration and respects UTF-16 columns', async () => {
    const { call } = setup();
    expect(await call('symbol_hover', 'one.ts', 1, 43)).toMatchObject({ contents: 'export function sub()' });
    expect(await call('document_symbol', 'one.ts', 1)).toMatchObject({
      symbols: [{ name: 'add', column: 17, endColumn: 25 }, { name: 'sub', column: 42 }],
    });
    expect(await call('symbol_references', 'zh.ts', 1, 11, false)).toMatchObject({
      locations: [{ relativePath: 'zh.ts', line: 2, column: sources['zh.ts'].split('\n')[1].indexOf('调用') + 1 }],
    });
  });

  it('respects declaration visibility and returns the first use per direct caller', async () => {
    const { call } = setup();
    const first = { relativePath: 'chain.ts', line: 2, column: 21 };
    expect(await call('symbol_references', 'chain.ts', 1, 11)).toMatchObject({
      locations: [{ relativePath: 'chain.ts', line: 1, column: 10 }, first],
    });
    expect(await call('symbol_references', 'chain.ts', 1, 11, false)).toMatchObject({ locations: [first] });
    expect(await call('symbol_references', 'lib.ts', 1, 18, false)).toMatchObject({
      locations: [{ relativePath: 'main.ts', line: 3, column: 10 }],
    });
  });

  it('keeps the call hierarchy one hop and implementations scoped to the right interface', async () => {
    const { call } = setup();
    const middle = { name: 'middle', relativePath: 'chain.ts', line: 2, column: 10 };
    expect(await call('incoming_calls', 'chain.ts', 1, 11)).toMatchObject({ calls: [middle] });
    expect(await call('outgoing_calls', 'chain.ts', 3, 11)).toMatchObject({ calls: [middle] });
    expect(await call('implementation', 'b.ts', 1, 11)).toMatchObject({
      locations: [{ relativePath: 'b.ts', line: 2, column: 7 }],
    });
    expect(await call('incoming_calls', 'b.ts', 1, 11)).toMatchObject({ calls: [] });
  });

  it('does not use a partial file or start graph work after a cancellation', async () => {
    const { registry, call, query, read } = setup(true);
    expect(await call('document_symbol', 'one.ts', 1)).toMatchObject({ available: false, symbols: [] });
    expect(await call('symbol_hover', 'one.ts', 1, 43)).toMatchObject({ available: false });
    const controller = new AbortController();
    read.mockImplementationOnce(async () => {
      controller.abort();
      return { content: sources['one.ts'], truncatedByBytes: false };
    });
    await expect(registry.execute('workspace_symbol_definition', {
      relativePath: 'one.ts', line: 1, column: 43,
    }, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(query).not.toHaveBeenCalled();
  });
});
