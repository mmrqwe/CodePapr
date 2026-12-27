import { describe, expect, it } from 'vitest';
import { buildWorkspaceProjectGraph, extractStructuralSymbols } from '../src';

function graph(source: string) {
  const path = 'src/lib.ts';
  const symbols = extractStructuralSymbols(path, source);
  const result = buildWorkspaceProjectGraph({
    root: '.', tree: '', files: [{ path, language: 'TypeScript', bytes: source.length, symbols }],
    fileContents: { [path]: { content: source } },
  });
  const labels = new Map(result.nodes.map(node => [node.id, node.label]));
  const edges = result.edges.filter(edge => edge.kind !== 'contains').map(edge =>
    [labels.get(edge.from), edge.kind, labels.get(edge.to)].join(' '));
  return { symbols, edges };
}

describe('TypeScript and JavaScript declaration boundaries', () => {
  it('recognizes generic, async and typed functions without leaking local declarations', () => {
    const { symbols, edges } = graph([
      'export function wrap<T>(value: T): T { return value; }',
      'export const use = async <T,>(value: T): Promise<T> => (',
      '  wrap(value)',
      ');',
      '/* comment */ export async function call<U>(item: U) {',
      '  const local = (x: U) => x;',
      '  return use(local(item));',
      '}',
      'function internal() { return "export async function ghost() {}"; }',
    ].join('\r\n'));
    expect(symbols.map(s => s.name)).toEqual(['wrap', 'use', 'call', 'internal']);
    expect(symbols[1]).toMatchObject({ kind: 'function', line: 2, exported: true, async: true });
    expect(symbols[3].async).toBeFalsy();
    expect(symbols[3].exported).toBe(false);
    expect(edges).toEqual(expect.arrayContaining(['use calls wrap', 'call calls use']));
  });

  it('keeps multiline headers, interface methods, and class bodies in the correct scope', () => {
    const { symbols, edges } = graph([
      'export interface Source<T> { tap(value: T): void; }',
      'export class Base<T> {}',
      'export abstract class Stream<T>',
      '  extends Base<T>',
      '  implements Source<T>',
      '{ // declaration',
      '  public override tap(value: T) { return this.pass(value); }',
      '  async pass<U>(value: U): Promise<U> { return value; }',
      '}',
      'export function outside() { const obj = { unrelated(){} }; }',
    ].join('\n'));
    expect(symbols.map(s => [s.name, s.containerName])).toEqual([
      ['Source', undefined], ['tap', 'Source'], ['Base', undefined], ['Stream', undefined],
      ['tap', 'Stream'], ['pass', 'Stream'], ['outside', undefined],
    ]);
    expect(edges).toEqual(expect.arrayContaining([
      'Stream extends Base', 'Stream implements Source', 'Stream.tap calls Stream.pass',
    ]));
  });

  it('uses the nearest declared base method for this and skips local overrides for super', () => {
    const { edges } = graph([
      'class Root { read() {} }',
      'class Mid extends Root { other() {} }',
      'class Child extends Mid { show() { return this.read(); } }',
      'class Last extends Child { read() {} show() { this.read(); super.read(); } }',
    ].join('\n'));
    expect(edges).toEqual(expect.arrayContaining([
      'Child.show calls Root.read', 'Last.show calls Last.read', 'Last.show calls Root.read',
    ]));
  });

  it('never invents a base target for inheritance cycles and ambiguous overloads', () => {
    const { edges } = graph([
      'class A extends B { show() { this.missing(); } }',
      'class B extends A {}',
      'class Parent { run(n: number): void; run(n: number) {} }',
      'class Child extends Parent { execute() { this.run(0); } }',
      'function missing() {}',
    ].join('\n'));
    expect(edges.filter(edge => edge.includes(' calls '))).toEqual([]);
  });

  it('separates compact same-line bodies including repeated calls and templates', () => {
    const { edges } = graph([
      'function one(){} function two(){}',
      'class Compact { a() { one(); } b() { return two(); } c() { one(); } }',
      'function multi(){ return `one() ${two()}`; }',
    ].join('\n'));
    expect(edges.sort()).toEqual(['Compact.a calls one', 'Compact.b calls two', 'Compact.c calls one', 'multi calls two'].sort());
  });

  it('keeps const enums and excludes class field initializers, decorators and generic construction', () => {
    const { symbols } = graph([
      'export const enum Mode { Ready, Set = Date.now() }',
      'class State {',
      '  private callbacks = new Map<string, Promise<number>>();',
      '  private readonly controller = new AbortController()',
      '  public state: Set<string> =',
      '    new Set();',
      '  private other = build<string, number>()',
      '  @cached(3)',
      '  public query(value: string) { return value; }',
      '  run: (n: number) => number = n => n + 1;',
      '}',
    ].join('\n'));
    expect(symbols.map(s => [s.name, s.kind])).toEqual([
      ['Mode', 'enum'], ['State', 'class'], ['query', 'method'], ['run', 'method'],
    ]);
  });

  it('does not parse closing JSX tags and endpoint labels as regex literals', () => {
    const symbols = extractStructuralSymbols('Options.tsx', [
      'export function Options() {',
      '  function prepare() {}',
      '  return (<select>',
      '    <option>Responses (/responses)</option>',
      '    <option>Messages (/messages)</option>',
      '  </select>);',
      '}',
      'export function after() {}',
    ].join('\n'));
    expect(symbols.map(s => [s.name, s.endLine])).toEqual([['Options', 7], ['after', 8]]);
  });

  it('masks regex literals but keeps divisions, calls and Unicode names', () => {
    const { symbols, edges } = graph([
      'function ghost() {}',
      'function 价格() { return 2; }',
      'export function 结账() {',
      '  const p = /ghost()|[}]/g;',
      '  const q = /ghost()|[}]</g;',
      '  return 20 / 价格();',
      '}',
    ].join('\n'));
    expect(symbols.map(s => s.name)).toEqual(['ghost', '价格', '结账']);
    expect(edges).toEqual(['结账 calls 价格']);
  });
});
