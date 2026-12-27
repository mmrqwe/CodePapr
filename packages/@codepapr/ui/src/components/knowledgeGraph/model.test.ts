import { describe, expect, it } from 'vitest';
import type { ProjectGraphNode, ProjectGraphEdge } from '@codepapr/core';
import { edgePaths, geometry, labelPositions, nodeName } from './drawing';
import { layout } from './layout';
import { indexGraph, overview, parseGraphCache, searchNodes, selectLayers } from './model';
import { layoutRequest } from './useLayout';
import { fitView, zoomAt } from './useViewport';

function file(id: string): ProjectGraphNode {
  return { id, label: id, path: 'src/' + id + '.ts', kind: 'file' };
}

function edge(from: string, to: string, kind: ProjectGraphEdge['kind'] = 'imports'): ProjectGraphEdge {
  return { id: from + '-' + to + '-' + kind, from, to, kind };
}

const nodes: ProjectGraphNode[] = [
  file('a'), file('b'), file('c'), file('d'), { ...file('e'), path: 'test/e.ts' },
  { ...file('a'), kind: 'symbol', id: 'start', label: 'start' },
  { ...file('a'), kind: 'symbol', id: 'local', label: 'local' },
  { ...file('b'), kind: 'symbol', id: 'connect', label: 'connect', qualifiedName: 'Pipe.connect', path: 'src/中文.ts',
    symbol: { name: 'connect', kind: 'function', line: 8, exported: true, signature: 'connect()' } },
];
const edges = [
  edge('b', 'c'), edge('a', 'b'), edge('b', 'a'), edge('c', 'd'), edge('e', 'a', 'tested_by'),
  edge('a', 'start', 'contains'), edge('start', 'connect', 'calls'), edge('start', 'local', 'calls'),
  edge('a', 'b'), edge('b', 'b'), edge('c', 'missing'),
];
const raw = { nodes, edges };
const index = indexGraph(raw);

describe('graph model', () => {
  it('treats missing, empty and obsolete caches as misses and rejects malformed data', () => {
    const cache = { cacheKey: 'new', projectGraph: { ...raw, summary: {}, files: [] } };
    expect(parseGraphCache(null)).toBeNull();
    expect(parseGraphCache(JSON.stringify({ projectGraph: { nodes: [], edges: [], summary: {} } }))).toBeNull();
    expect(parseGraphCache(JSON.stringify(cache), 'old')).toBeNull();
    expect(parseGraphCache(JSON.stringify(cache), 'new')).toEqual(cache.projectGraph);
    for (const bad of [
      '{} invalid', { edges: [], nodes: [null] }, { nodes, edges: [{ ...edges[0], kind: '???' }] },
      { edges, nodes: [{ ...nodes[0], qualifiedName: 3 }] }, { edges, nodes: [{ ...nodes[0], symbol: { signature: {} } }] },
    ]) {
      expect(() => parseGraphCache(typeof bad === 'string' ? bad : JSON.stringify({ projectGraph: { ...bad, summary: {} } }))).toThrow();
    }
  });

  it('drops dangling, self, contains and duplicate edges without conflating directions', () => {
    expect(index.edges).toHaveLength(7);
    expect(index.incoming.get('a')?.map((e) => e.from)).toEqual(['b', 'e']);
    expect(index.outgoing.get('a')?.map((e) => e.to)).toEqual(['b']);
    expect(index.degree('a')).toBe(3);
    expect(selectLayers(index, new Set(['deps'])).nodes).toHaveLength(5);
    expect(selectLayers(index, new Set(['hierarchy'])).nodes).toEqual([]);
    expect(selectLayers(index, new Set(['calls'])).nodes.map((n) => n.id)).toEqual(['start', 'connect']);
  });

  it('retains isolated files and includes both endpoints of inheritance links', () => {
    const graph = indexGraph({ nodes, edges: [edge('start', 'connect', 'implements')] });
    expect(selectLayers(graph, new Set(['deps'])).nodes.length).toBe(5);
    expect(selectLayers(graph, new Set(['hierarchy'])).nodes.map((n) => n.id)).toEqual(['start', 'connect']);
  });

  it('ranks the center first, traverses complete hops and limits display independently of search', () => {
    const data = selectLayers(index, new Set(['deps']));
    expect(overview(data, index, { id: 'a', depth: 1 }).nodes.map((n) => n.id)).toEqual(['a', 'b', 'e']);
    expect(overview(data, index, { id: 'a', depth: 2 }).nodes.map((n) => n.id)).toContain('c');
    const view = overview(data, index, { id: 'd', depth: 2 }, 2, 1);
    expect(view.truncated).toBe(true);
    expect(view.nodes[0].id).toBe('d');
    expect(view.nodes.length).toBe(2);
    expect(searchNodes(data.nodes, 'e')[0].id).toBe('e');
    expect(data.nodes.map((n) => n.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('finds Unicode paths, qualified names, case-insensitive and subsequence matches', () => {
    for (const query of ['srC\\中文', '中文.ts', 'pipe.con', 'cnct', 'PCnt', ' Connect ']) {
      expect(searchNodes(nodes, query)[0].id).toBe('connect');
    }
    expect(searchNodes(nodes, '  ')).toEqual([]);
    expect(nodeName(nodes.at(-1)!)).toBe('connect · src/中文.ts:8');
  });

  it('keeps the worker input immutable, deterministic, compact and finite', () => {
    const data = selectLayers(index, new Set(['deps', 'calls']));
    const request = layoutRequest(data, index);
    const original = JSON.stringify(request);
    const points = layout(request);
    expect(layout(request)).toEqual(points);
    expect(points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    expect(JSON.stringify(request)).toBe(original);
    expect(original).not.toContain('中文.ts');
    expect(layout({ nodes: [], links: [] })).toEqual([]);
    const scene = geometry(data, request, points);
    expect(scene.nodes[0].color).not.toBe(scene.nodes[4].color);
    const rendered = edgePaths(scene.edges, 'a');
    expect(rendered.related).toEqual(new Set(['a', 'b', 'e']));
    expect(rendered.arrows.every((a) => !a.d.includes('NaN'))).toBe(true);
    expect(labelPositions(scene, 14).size).toBeGreaterThan(0);
    const fit = fitView(scene, { width: 440, height: 320 });
    for (const { x, y } of points) {
      expect(Math.abs(fit.x + x * fit.scale - 220)).toBeLessThan(220);
      expect(Math.abs(fit.y + y * fit.scale - 160)).toBeLessThan(160);
    }
  });

  it('zooms around the pointer and clamps extreme wheel input', () => {
    const view = { x: 12, y: 5, scale: 1 };
    const point = { x: 70, y: 25 };
    expect(zoomAt(view, 2, point)).toEqual({ x: -46, y: -15, scale: 2 });
    expect(zoomAt(view, 50, point).scale).toBe(6);
    expect(zoomAt(view, 0, point).scale).toBeGreaterThan(0);
  });
});
