import { describe, expect, it } from 'vitest';
import { buildWorkspaceProjectGraph, extractStructuralSymbols } from '../src/tool/projectGraph';

function graphOf(sources: Record<string, string>, maxEdges?: number) {
  return buildWorkspaceProjectGraph({
    root: '.',
    tree: '',
    maxEdges,
    files: Object.entries(sources).map(([path, content]) => ({
      path, bytes: content.length, language: '', symbols: extractStructuralSymbols(path, content),
    })),
    fileContents: Object.fromEntries(Object.entries(sources).map(([path, content]) => [path, { content }])),
  });
}

describe('project-local includes and modules', () => {
  function imports(sources: Record<string, string>) {
    const graph = graphOf(sources);
    expect(graph.degraded).not.toBe(true);
    return graph.edges.filter((edge) => edge.kind === 'imports').map((edge) => edge.to).sort();
  }

  it('prefers quoted C/C++ headers beside the caller and follows explicit parent segments', () => {
    expect(imports({
      '源 文件/main.cpp': '#include "config.h"\n#include "../inc/公共 头.hpp"',
      'config.h': '', '源 文件/config.h': '', 'inc/公共 头.hpp': '',
    })).toEqual(['file:inc/公共 头.hpp', 'file:源 文件/config.h']);
  });

  it('recognizes compact includes and ignores block-comment directives', () => {
    expect(imports({
      'src/main.c': '/*\n#include "skip.h"\n*/\n#include"real.h"\n# include<api/utils.h>',
      'src/skip.h': '', 'src/real.h': '', 'inc/api/utils.h': '',
    })).toEqual(['file:inc/api/utils.h', 'file:src/real.h']);
  });

  it('ignores header and module examples in multiline strings and comments', () => {
    expect(imports({
      'main.cpp': 'auto text = R"doc(\n#include "skip.h"\n)doc";\n#include "real.h"',
      'skip.h': '', 'real.h': '',
      'main.rb': [
        '=begin example', 'require_relative "bad"', '=end',
        'text = "start', "  require_relative 'bad'", 'end"', 'require_relative "ok"',
      ].join('\r\n'),
      'bad.rb': '', 'ok.rb': '',
      'main.swift': '/* outer /* inner */\nimport Fake\n*/\nimport Real',
      'Fake.swift': '', 'Real.swift': '',
    })).toEqual(['file:Real.swift', 'file:ok.rb', 'file:real.h']);
  });

  it('resolves explicit suffixes independently of ambiguous basenames', () => {
    expect(imports({
      'src/a.cpp': '#include "config.h"\n#include <platform/config.h>',
      'src/b.cpp': '#include "config.h"\n#include <platform/config.h>',
      'inc/platform/config.h': '', 'app/config.h': '',
    })).toEqual(['file:inc/platform/config.h', 'file:inc/platform/config.h']);
  });

  it('does not invent a .h extension for system headers', () => {
    expect(imports({ 'src/main.cc': '#include <map>', 'src/map.h': '' })).toEqual([]);
  });

  it('uses declared relative Ruby paths with or without the extension', () => {
    expect(imports({
      'src/main.rb': 'require_relative "lib/api"\nrequire_relative("../common/base.rb")\nrequire "support.rb"',
      'lib/api.rb': '', 'src/lib/api.rb': '', 'common/base.rb': '', 'common/support.rb': '',
    })).toEqual(['file:common/base.rb', 'file:common/support.rb', 'file:src/lib/api.rb']);
  });

  it('keeps missing relative Ruby paths local', () => {
    expect(imports({ 'src/main.rb': 'require_relative "missing"', 'other/missing.rb': '' })).toEqual([]);
  });

  it('resolves Swift test imports, qualified declarations and exact-cased source names', () => {
    expect(imports({
      'Tests/App.swift': 'import CoreUtils\n@testable import Clients\nimport func Helpers.run\n/*\nimport Fake\n*/',
      'CoreUtils.swift': '', 'Sources/Clients/Clients.swift': '', 'Sources/Helpers/Helpers.swift': '', 'lib/Fake.swift': '',
    })).toEqual(['file:CoreUtils.swift', 'file:Sources/Clients/Clients.swift', 'file:Sources/Helpers/Helpers.swift']);
  });

  it.each([
    ['src/main.cpp', '#include "config.h"', 'config.h'],
    ['src/main.swift', 'import Utils', 'Utils.swift'],
    ['src/main.rb', 'require "support"', 'support.rb'],
  ])('does not pick a duplicate suffix based on file order in %s', (source, content, name) => {
    for (const [first, second] of [['a', 'b'], ['b', 'a']]) {
      expect(imports({ [source]: content, [first + '/' + name]: '', [second + '/' + name]: '' })).toEqual([]);
    }
  });
});

describe('Python imports', () => {
  const worker = 'def work(): pass';
  const caller = (module: string) => 'from ' + module + ' import worker as w\ndef demo():\n    w.work()';

  it.each(['helper', '.helper'])('resolves a namespace package without __init__.py from %s', (module) => {
    const graph = graphOf({
      '代码 示例/demo.py': caller(module),
      '代码 示例/helper/worker.py': worker,
    });
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'imports', to: 'file:代码 示例/helper/worker.py' }));
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'calls', to: expect.stringContaining('helper/worker.py:') }));
  });

  it.each([['.', 'src/demo.py'], ['..', 'src/nested/demo.py']])(
    'keeps package-relative %s imports separate from a JS index', (module, sourcePath) => {
      const graph = graphOf({
        [sourcePath]: caller(module),
        'src/index.ts': 'export function work() {}',
        'src/__init__.py': '',
        'src/worker.py': worker,
      });
      const destinations = graph.edges.filter((edge) => edge.kind === 'imports').map((edge) => edge.to).sort();
      expect(destinations).toEqual(['file:src/__init__.py', 'file:src/worker.py']);
      expect(graph.summary.calls).toBe(1);
    },
  );

  it('does not bind a child from an unrelated package when the selected one lacks that module', () => {
    const graph = graphOf({
      'src/demo.py': caller('helper'),
      'src/helper/__init__.py': '',
      'examples/helper/worker.py': worker,
    });
    expect(graph.edges.filter((edge) => edge.kind === 'imports').map((edge) => edge.to)).toEqual(['file:src/helper/__init__.py']);
    expect(graph.summary.calls).toBe(0);
  });

  it('rejects ambiguous suffix matches and refreshes the index when files change', () => {
    const sources = { 'demo.py': 'from helper.worker import work\ndef demo():\n    work()' };
    const first = { ...sources, 'one/helper/worker.py': worker };
    expect(graphOf(first).summary.calls).toBe(1);
    expect(graphOf({ ...first, 'two/helper/worker.py': worker }).summary.imports).toBe(0);
    expect(graphOf({ ...sources, 'two/helper/worker.py': worker }).edges)
      .toContainEqual(expect.objectContaining({ kind: 'calls', to: expect.stringContaining('two/helper/worker.py:') }));
  });

  it('does not guess between two packages even if only one defines the requested child', () => {
    expect(graphOf({
      'demo.py': caller('helper'),
      'first/helper/__init__.py': '',
      'second/helper/__init__.py': '',
      'first/helper/worker.py': worker,
    }).summary.imports).toBe(0);
  });
});

describe('Go module imports', () => {
  const module = 'module unit.test/fixture\n\ngo 1.24';
  const pkg = 'package service\nfunc Work() {}';
  const app = (imports: string, receiver = 'service') => 'package main\n' + imports + '\nfunc main(){ ' + receiver + '.Work() }';
  const specifier = '"unit.test/fixture/internal/service"';

  it.each([
    ['import ' + specifier, 'service'],
    ['import svc ' + specifier, 'svc'],
    ['import (\n// "unit.test/fixture/other"\nsvc ' + specifier + '\n)', 'svc'],
  ])('connects %s to a package at the module root', (imports, receiver) => {
    const graph = graphOf({
      'go.mod': module,
      'cmd/app/main.go': app(imports, receiver),
      'internal/service/worker.go': pkg,
      'other/worker.go': pkg,
    });
    expect(graph.edges.filter((e) => e.kind === 'imports').map((e) => e.to)).toEqual(['file:internal/service/worker.go']);
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'calls', to: expect.stringContaining('internal/service/worker.go:') }));
  });

  it('uses the declared package name and resolves members in different non-test files', () => {
    const graph = graphOf({
      'go.mod': module,
      'main.go': app('import "unit.test/fixture/svc/v2"'),
      'svc/v2/setup.go': 'package service\nfunc Setup() {}',
      'svc/v2/worker.go': pkg,
      'svc/v2/worker_test.go': pkg,
      'svc/v2/_ignored.go': pkg,
    });
    expect(graph.edges.filter((edge) => edge.kind === 'imports').map((e) => e.to).sort())
      .toEqual(['file:svc/v2/setup.go', 'file:svc/v2/worker.go']);
    expect(graph.edges).toContainEqual(expect.objectContaining({ kind: 'calls', to: expect.stringContaining('svc/v2/worker.go:') }));
  });

  it('keeps nested modules separate, even when paths share the same prefix', () => {
    const graph = graphOf({
      'go.mod': module,
      'main.go': app('import "unit.test/fixture/工具 层/internal/service"'),
      '工具 层/go.mod': 'module "unit.test/child"',
      '工具 层/cmd/worker/main.go': app('import "unit.test/child/internal/service"'),
      '工具 层/internal/service/task.go': pkg,
      'internal/service/worker.go': pkg,
      'external/main.go': app('import "unit.test/fixture2/internal/service"'),
    });
    expect(graph.edges.filter((e) => e.kind === 'imports')).toEqual([
      expect.objectContaining({ from: 'file:工具 层/cmd/worker/main.go', to: 'file:工具 层/internal/service/task.go' }),
    ]);
    expect(graph.summary.calls).toBe(1);
  });

  it('preserves package dependencies without guessing among build-specific implementations', () => {
    const files = {
      'go.mod': module,
      'cmd/app/main.go': app('import ' + specifier),
      'internal/service/worker_windows.go': pkg,
      'internal/service/worker_linux.go': pkg,
    };
    expect(graphOf(files).summary).toMatchObject({ imports: 2, calls: 0 });
    expect(graphOf(files, 1).summary).toMatchObject({ imports: 1, calls: 0, truncated: true });
  });

  it('does not treat comments, string literals or external dependencies as package bindings', () => {
    const graph = graphOf({
      'go.mod': module,
      'cmd/app/main.go': app('/*\nimport ' + specifier + '\n*/\nimport "vendor.test/service"\nconst text = ' + specifier),
      'internal/service/worker.go': pkg,
    });
    expect(graph.summary).toMatchObject({ imports: 0, calls: 0 });
  });
});
