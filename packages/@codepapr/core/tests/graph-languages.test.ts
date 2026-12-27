import { describe, expect, it } from 'vitest';
import { buildWorkspaceProjectGraph, extractStructuralSymbols } from '../src';

function graph(sources: Record<string, string>) {
  const files = Object.entries(sources).map(([path, content]) => ({
    path, language: '', bytes: content.length, symbols: extractStructuralSymbols(path, content),
  }));
  const fileContents = Object.fromEntries(Object.entries(sources).map(([key, content]) => [key, { content, bytes: content.length }]));
  const result = buildWorkspaceProjectGraph({ root: '.', tree: '', files, fileContents });
  expect(result.degraded).not.toBe(true);
  const byId = new Map(result.nodes.map(node => [node.id, node.symbol?.name ?? node.path]));
  return result.edges.filter(e => e.kind !== 'contains').map(e => [e.kind, byId.get(e.from), byId.get(e.to)]);
}

describe('fallback declarations outside non-code ranges', () => {
  it.each([
    ['src/a.go', 'func Fake() {}', 'func Visible() {}'],
    ['src/main.rs', 'pub fn fake() {}', 'pub fn Visible() {}'],
    ['src/service.cpp', 'void fake() {}', 'void Visible() {}'],
    ['src/Example.java', 'class Fake {}', 'class Visible {}'],
    ['src/Example.cs', 'class Fake {}', 'class Visible {}'],
    ['src/Example.swift', 'class Fake {}', 'class Visible {}'],
  ])('ignores block comments without shifting lines in %s', (file, fake, real) => {
    const items = extractStructuralSymbols(file, ['/*', fake, '*/', real].join('\r\n'));
    expect(items.map(item => [item.name, item.line])).toEqual([['Visible', 4]]);
  });

  it('ignores Python docstring examples, including scope changes inside them', () => {
    const example = [
      'class Service:', '    """Example:', 'class Sample:', '    def fake(self): pass', '    """',
      '    async def fetch(self): pass',
    ];
    const symbols = extractStructuralSymbols('app.py', example.join('\n'));
    expect(symbols.map(item => item.name)).toEqual(['Service', 'fetch']);
    expect(symbols[1]).toMatchObject({ containerName: 'Service', line: 6, async: true });
  });

  it('keeps Rust methods on their impl when strings and comments contain closing braces', () => {
    const code = ['impl Reader {', '    pub fn sample() { println!("}}"); }', '    // }', '    pub fn read(&self) {}', '}'];
    expect(extractStructuralSymbols('lib.rs', code.join('\n'))).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'read', kind: 'method', containerName: 'Reader', line: 4 }),
    ]));
  });

  it('recognizes Go generic types, generic functions and pointer receiver names', () => {
    const code = ['package util', 'type Box[T any] struct { item T }', 'func Wrap[T any](v T) Box[T] { return Box[T]{v} }',
      'func (b *Box[K]) Get() K { return b.item }'];
    const symbols = extractStructuralSymbols('box.go', code.join('\n'));
    expect(symbols.map(s => s.name)).toEqual(['Box', 'Wrap', 'Get']);
    expect(symbols[2]).toMatchObject({ kind: 'method', containerName: 'Box' });
  });

  it('keeps type ownership with C# Allman braces and recognizes the constructor', () => {
    const source = ['public class Host', '{', '  public Host()', '  {', '  }', '  public void Run ()', '  {',
      '    Call();', '  }', '}', 'public class Next {}'];
    const symbols = extractStructuralSymbols('Host.cs', source.join('\n'));
    expect(symbols.map(s => [s.name, s.kind, s.containerName])).toEqual([
      ['Host', 'class', undefined], ['Host', 'constructor', 'Host'], ['Run', 'method', 'Host'], ['Next', 'class', undefined],
    ]);
  });
});

describe('project graph for mixed-language workspaces', () => {
  it.each([
    ['src/Main.java', 'import lib.Client;', 'lib/Client.java'],
    ['src/Main.cs', 'using lib.Client;', 'lib/Client.cs'],
    ['src/main.kt', 'import lib.Client', 'lib/Client.kt'],
    ['src/main.php', 'use lib\\Client;', 'lib/Client.php'],
    ['src/main.dart', "import 'client.dart';", 'src/client.dart'],
  ])('keeps real imports and excludes block comments in %s', (path, statement, target) => {
    expect(graph({ [path]: '/*\n' + statement + '\n*/', [target]: '' })).toEqual([]);
    expect(graph({ [path]: statement, [target]: '' })).toContainEqual(['imports', path, target]);
  });

  it('does not add C# type references from comments, text or ambiguous sources', () => {
    const sources = { 'a/Client.cs': 'class Client {}', 'a/Data.cs': 'struct Data {}' };
    expect(graph({ ...sources, 'Host.cs': '// new Client()\nvar s = "Data.Start()";' })).toEqual([]);
    expect(graph({ ...sources, 'b/Client.cs': 'class Client {}', 'Host.cs': 'var c = new Client();' })).toEqual([]);
    expect(graph({ ...sources, 'Host.cs': 'var c = new Client();' })).toContainEqual(['imports', 'Host.cs', 'a/Client.cs']);
  });

  it('retains Java parents, direct package members and static method bindings', () => {
    const main = 'src/main/java/app/Runner.java';
    const tools = 'src/main/java/lib/Helpers.java';
    const links = graph({
      'src/main/java/lib/Base.java': 'public class Base<T> {}',
      'src/main/java/lib/Task.java': 'public interface Task {}',
      'src/main/java/lib/hidden/Extra.java': 'public class Extra {}',
      [tools]: 'public class Helpers {\n  public static void go() {}\n}',
      'other/Decoy.java': 'class Decoy {\n  public static void go() {}\n}',
      [main]: [
        'package app;', 'import lib.*;', 'import static lib.Helpers.go;',
        'public class Runner extends Base<String> implements Task {',
        '    public void run() {', '        go();', '    }', '}',
      ].join('\n'),
    });
    expect(links).toContainEqual(['imports', main, 'src/main/java/lib/Base.java']);
    expect(links).not.toContainEqual(['imports', main, 'src/main/java/lib/hidden/Extra.java']);
    expect(links).toContainEqual(['imports', main, 'go']);
    expect(links).toContainEqual(['calls', 'run', 'go']);
    expect(links).toContainEqual(['extends', 'Runner', 'Base']);
    expect(links).toContainEqual(['implements', 'Runner', 'Task']);
  });

  it('does not synthesize Java methods from calls or control statements', () => {
    const code = ['class App {', '  public App() {}', '  public void run() {',
      '    if (ready()) {', '      serve();', '    }', '    return;', '  }', '}'];
    expect(extractStructuralSymbols('App.java', code.join('\n')).map(s => [s.name, s.kind, s.containerName])).toEqual([
      ['App', 'class', undefined], ['App', 'constructor', 'App'], ['run', 'method', 'App'],
    ]);
  });

  it('distinguishes C++ functions, methods, constructors and multiple inheritance', () => {
    const code = [
      'class Left {};', 'struct Right {};', 'class Child : public Left, private Right', '{', 'public:',
      '  Child();', '  void run() {', '    if (ready()) {', '      start();', '    }', '  }', '};',
      'int main() {', '  return start();', '}',
    ].join('\n');
    const symbols = extractStructuralSymbols('main.cpp', code);
    expect(symbols.map(s => [s.name, s.kind, s.containerName])).toEqual([
      ['Left', 'class', undefined], ['Right', 'struct', undefined], ['Child', 'class', undefined],
      ['Child', 'constructor', 'Child'], ['run', 'method', 'Child'], ['main', 'function', undefined],
    ]);
    const edges = graph({ 'main.cpp': code });
    expect(edges).toContainEqual(['extends', 'Child', 'Left']);
    expect(edges).toContainEqual(['extends', 'Child', 'Right']);
  });

  it('uses resolved Swift type kinds to distinguish inheritance from conformance', () => {
    const links = graph({
      'Task.swift': 'public protocol Task {}',
      'Item.swift': 'struct Item: Task {}',
      'Base.swift': 'public class Base {}',
      'Child.swift': 'public class Child: Base, Task {}',
      'Single.swift': 'public class Single: Task {}',
    });
    expect(links).toContainEqual(['implements', 'Item', 'Task']);
    expect(links).toContainEqual(['extends', 'Child', 'Base']);
    expect(links).toContainEqual(['implements', 'Child', 'Task']);
    expect(links).toContainEqual(['implements', 'Single', 'Task']);
  });
});

describe('scope and language-specific syntax', () => {
  it('does not treat a generic bound as the parent or invent edges from the wrong language', () => {
    const links = graph({
      'lib/Bound.ts': 'export class Bound {}',
      'lib/Real.ts': 'export class Real {}',
      'box.ts': 'import { Real } from "./lib/Real";\nexport class Box<T extends Bound> extends Real {}',
      'other.java': 'public class Alien {}',
      'wrong.ts': 'export class Wrong extends Alien {}',
    });
    expect(links).toContainEqual(['extends', 'Box', 'Real']);
    expect(links.filter(e => e[0] === 'extends')).toHaveLength(1);
  });

  it('does not guess a parent by file order when two packages export the same type', () => {
    const links = graph({
      'a/Base.cs': 'class Base {}',
      'b/Base.cs': 'class Base {}',
      'Child.cs': 'class Child : Base {}',
    });
    expect(links).toEqual([]);
  });

  it('keeps Rust lifetimes, nested comments, raw strings and trait methods scoped', () => {
    const code = [
      "pub struct Reader<'a> { slice: &'a str }",
      "impl<'a> Reader<'a>", '{', '  /* outer /* inner */', '  fn ghost() {}', '  */',
      "  pub fn borrow(&self) -> &'a str {", '    let s = r###" } "', '    fn hidden() {}', '    "###;',
      '    self.slice', '  }', '  pub fn run(&self) { self.borrow(); }', '}',
      'pub trait Work {', '  fn execute(&self);', '}', 'pub fn last() {}',
    ].join('\n');
    const symbols = extractStructuralSymbols('a.rs', code);
    expect(symbols.map(s => s.name)).toEqual(['Reader', 'borrow', 'run', 'Work', 'execute', 'last']);
    expect(symbols.find(s => s.name === 'execute')?.containerName).toEqual('Work');
    expect(graph({ 'a.rs': code })).toContainEqual(['calls', 'run', 'borrow']);
  });

  it('preserves real methods named like builtins in other languages and skips unknown receivers', () => {
    const links = graph({
      'app.ts': [
        'export function map() {}', 'export function print() {}', 'export function unrelated() {}',
        'export function run() { map(); print(); other?.unrelated(); array.filter(x => x).unrelated(); }',
      ].join('\n'),
      'api.cpp': 'void _copy() {}\nvoid test() { _copy(); }',
    });
    expect(links).toContainEqual(['calls', 'run', 'map']);
    expect(links).toContainEqual(['calls', 'run', 'print']);
    expect(links).not.toContainEqual(['calls', 'run', 'unrelated']);
    expect(links).toContainEqual(['calls', 'test', '_copy']);
  });

  it('resolves an unqualified PascalCase call in the containing C# type', () => {
    const links = graph({
      'Host.cs': 'class Service {\n  void Run() { Process(); }\n  void Process() {}\n}\nclass Decoy {\n  void Process() {}\n}',
    });
    expect(links).toContainEqual(['calls', 'Run', 'Process']);
  });

  it('resolves generic calls without turning a less-than comparison into a C++ call', () => {
    const links = graph({
      'src/main.cpp': 'int value() {}\nvoid pass() {}\nvoid use() {\n  if (value < limit) { pass<int>(); }\n}',
      'src/box.go': 'package test\nfunc Wrap[T any](t T) {}\nfunc Run() { Wrap[int](1) }',
    });
    expect(links).toContainEqual(['calls', 'use', 'pass']);
    expect(links).toContainEqual(['calls', 'Run', 'Wrap']);
    expect(links).not.toContainEqual(['calls', 'use', 'value']);
  });
});

describe('resolving bindings across large workspaces', () => {
  it('does not bind an unrelated method on another type to a bare call', () => {
    const links = graph({
      'Features.cs': 'class One {\n  void Run() { Process(); }\n}\nclass Other {\n  void Process() {}\n}',
      'entry.ts': 'export function start() { act(); }\nclass Widget {\n  act() {}\n}',
    });
    expect(links.filter(edge => edge[0] === 'calls')).toEqual([]);
  });

  it('leaves conflicting Java wildcard bindings unresolved even if file order changes', () => {
    const main = 'import static a.Fns.*;\nimport static b.Fns.*;\nclass App {\n  void run() { pick(); }\n}';
    const fns = 'public class Fns {\n  public static void pick() {}\n}';
    const links = graph({ 'App.java': main, 'a/Fns.java': fns, 'b/Fns.java': fns });
    expect(links.filter(edge => edge[0] === 'calls')).toEqual([]);
    const explicit = graph({ 'App.java': 'import static a.Fns.pick;\n' + main, 'a/Fns.java': fns, 'b/Fns.java': fns });
    expect(explicit.filter(edge => edge[0] === 'calls')).toEqual([['calls', 'run', 'pick']]);
  });

  it('does not bind an ambiguous transitive star through an extra duplicate path', () => {
    const links = graph({
      'one.ts': 'export function hit() {}',
      'two.ts': 'export function hit() {}',
      'both.ts': 'export * from "./one";\nexport * from "./two";',
      'again.ts': 'export * from "./both";\nexport * from "./one";',
      'caller.ts': 'import { hit } from "./again";\nexport function run() { hit(); }',
    });
    expect(links).not.toContainEqual(['calls', 'run', 'hit']);
  });
});
