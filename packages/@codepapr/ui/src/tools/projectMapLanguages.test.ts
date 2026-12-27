import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildWorkspaceProjectGraph, buildWorkspaceProjectMapSync } from './workspaceProjectGraphShared';
import { buildWorkspaceProjectMap, extractProjectMapSymbols, getOrCreateDispatcher } from './workspaceToolUtils';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

function project(sources: Record<string, string>) {
  const files = Object.entries(sources);
  return {
    entries: files.map(([path, content]) => ({ path, name: path, isDir: false, bytes: content.length })),
    fileContents: Object.fromEntries(files.map(([path, content]) => [path, { content, bytes: content.length }])),
  };
}

afterEach(() => invoke.mockReset());

describe('project map languages in workers and on the main thread', () => {
  it.each([
    ['Main.java', '/*\npublic class Example {}\n*/'],
    ['app.py', '"""\ndef sample():\n    pass\n"""'],
    ['lib.rs', '/*\npub fn hidden() {}\n*/'],
    ['lib.ts', '/*\nexport class Example {}\n*/'],
  ])('does not reinstate commented symbols through the last fallback in %s', async (path, source) => {
    const params = project({ [path]: source });
    expect(buildWorkspaceProjectMapSync(params).files).toEqual([]);
    expect((await buildWorkspaceProjectMap(params)).files).toEqual([]);
  });

  it.each([
    ['app.kt', 'class KotlinApp {}', 'KotlinApp'],
    ['lib/app.dart', 'class FlutterApp {}', 'FlutterApp'],
    ['src/User.php', '<?php\nclass User {}', 'User'],
    ['lib/service.rb', 'class Service\nend', 'Service'],
    ['src/App.java', 'public class App {}', 'App'],
  ])('keeps the same declarations on both paths for %s', async (path, source, name) => {
    const params = project({ [path]: source });
    for (const map of [buildWorkspaceProjectMapSync(params), await buildWorkspaceProjectMap(params)]) {
      expect(map.files).toHaveLength(1);
      expect(map.files[0].symbols[0]).toMatchObject({ name, kind: 'class' });
    }
  });

  it('preserves side-effect dependencies from files with no exported symbols', async () => {
    const params = project({
      'src/enable.ts': "import './flags';", 'src/flags.ts': 'export const FLAG = true;',
      'worker.rb': "require_relative 'lib/user'", 'lib/user.rb': 'class User\nend',
      'init.dart': "import 'lib/app.dart';", 'lib/app.dart': 'class App {}',
    });
    for (const projectMap of [buildWorkspaceProjectMapSync(params), await buildWorkspaceProjectMap(params)]) {
      const graph = buildWorkspaceProjectGraph({ projectMap, ...params });
      const files = graph.edges.filter(e => e.kind === 'imports').map(e => [e.from, e.to]);
      expect(files).toContainEqual(['file:src/enable.ts', 'file:src/flags.ts']);
      expect(files).toContainEqual(['file:worker.rb', 'file:lib/user.rb']);
      expect(files).toContainEqual(['file:init.dart', 'file:lib/app.dart']);
    }
  });

  it('includes only configuration keys and markup selectors, never inline values', async () => {
    const params = project({
      'app.json': '{\n  "token": "synthetic-value"\n}',
      'config.yml': 'token: synthetic-value',
      'index.html': '<main title="synthetic-value">text</main>',
      'styles.css': '.panel { content: "synthetic-value"; }',
    });
    for (const map of [buildWorkspaceProjectMapSync(params), await buildWorkspaceProjectMap(params)]) {
      expect(map.files.map(f => f.symbols[0].name)).toEqual(['token', 'token', 'main', '.panel']);
      expect(JSON.stringify(map)).not.toContain('synthetic-value');
    }
  });

  it('does not promote a low-confidence native fallback to LSP', async () => {
    invoke.mockResolvedValue([{
      name: 'Hello', kind: 5, signature: 'class Hello', line: 0, column: 6,
      symbolSource: 'regex', exported: false,
    }]);
    const dispatch = await getOrCreateDispatcher().extractSymbols('ruby', 'a.rb', 'class Hello\nend');
    expect(dispatch).toMatchObject({ source: 'regex', confidence: 'low' });
    expect(dispatch.symbols[0].symbolSource).toBe('regex');
  });

  it('preserves a requested limit above 30 declarations on the standalone fallback', async () => {
    const source = Array.from({ length: 45 }, (_, i) => 'export function f' + i + '() {}').join('\n');
    expect(await extractProjectMapSymbols('a.ts', source, 42)).toHaveLength(42);
  });
});
