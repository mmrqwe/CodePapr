import type { ProjectGraphNode } from '@codepapr/core';
import type { LayoutRequest, Point } from './layout';
import type { GraphData } from './model';

// Place the most connected labels first. Compute in graph units so the same
// bounds work when zooming out over a dense project.
export function labelPositions(scene: Geometry, fontSize: number): Set<string> {
  const placed: Array<Point & { width: number }> = [];
  const labels = new Set<string>();
  for (const { node, point, radius } of scene.nodes) {
    if (placed.length >= 46) break;
    const width = fontSize * (Math.min(node.label.length, 24) * 0.62 + 2);
    const y = point.y + radius + fontSize + 5;
    if (placed.some((other) => Math.abs(y - other.y) < fontSize * 1.5 &&
      Math.abs(point.x - other.x) < (width + other.width) / 2)) continue;
    // Avoid drawing names across adjacent nodes at overview zoom levels.
    const middle = y - fontSize * 0.36;
    if (scene.nodes.some((other) => other.node !== node &&
      Math.abs(middle - other.point.y) < fontSize * 0.6 + other.radius &&
      Math.abs(point.x - other.point.x) < width / 2 + other.radius)) continue;
    placed.push({ x: point.x, y, width });
    labels.add(node.id);
  }
  return labels;
}

export const EDGE_COLORS: Record<string, string> = {
  imports: '#58a6ff',
  reexports: '#d29922',
  extends: '#3fb950',
  implements: '#8b949e',
  calls: '#f78166',
  contains: '#6e7681',
  tested_by: '#2dd4bf',
  configures: '#c084fc',
};

const FOLDER_COLORS = [
  '#6366f1', '#0d9488', '#e8722c', '#db2777', '#059dd1',
  '#d6a018', '#22a558', '#9c57cf', '#f43f5e', '#3b73b6',
  '#a855f7', '#db2777', '#ea580c', '#ca8a04', '#16a34a',
];

export function nodePath(node: ProjectGraphNode) {
  return node.path + (node.symbol?.line ? ':' + node.symbol.line : '');
}

export function nodeName(node: ProjectGraphNode) {
  return node.label + ' · ' + nodePath(node);
}

export function geometry(data: GraphData, request: LayoutRequest, points: Point[]) {
  const folders = [...new Set(request.nodes.map((n) => n.cluster))].sort();
  const colors = new Map(folders.map((key, i) => [key, FOLDER_COLORS[i % FOLDER_COLORS.length]]));
  const nodes = data.nodes.map((node, i) => {
    const { cluster, radius } = request.nodes[i];
    return { node, point: points[i], radius, color: colors.get(cluster)! };
  });
  const reverse = new Set(request.links.map(({ source, target }) => source + ':' + target));
  const edges = data.edges.map((edge, i) => {
    const { source, target } = request.links[i];
    const a = nodes[source];
    const b = nodes[target];
    const dx = b.point.x - a.point.x;
    const dy = b.point.y - a.point.y;
    const dist = Math.max(Math.hypot(dx, dy), 1);
    const bend = reverse.has(target + ':' + source) ? 0.2 : 0;
    const mid = { x: a.point.x + dx / 2 - bend * dy, y: a.point.y + dy / 2 + bend * dx };
    const end = (b.radius + 4) / (dist * Math.hypot(0.5, bend));
    // Stop the arrow before its target. Reverse edges take opposite arcs.
    const x = b.point.x + (mid.x - b.point.x) * end;
    const y = b.point.y + (mid.y - b.point.y) * end;
    const path = 'M' + a.point.x + ',' + a.point.y + ' Q' + mid.x + ',' + mid.y + ' ' + x + ',' + y;
    return { edge, path };
  });
  return { nodes, edges };
}

export type Geometry = ReturnType<typeof geometry>;

// Batch paths of the same style, avoiding a DOM element per relationship.
export function edgePaths(edges: Geometry['edges'], active?: string) {
  const paths = new Map<string, string[]>();
  const arrows: Array<{ kind: string; hot: boolean; d: string }> = [];
  const related = new Set<string>();
  for (const { edge, path } of edges) {
    const hot = active === edge.from || active === edge.to;
    if (hot) {
      related.add(edge.from);
      related.add(edge.to);
    }
    if (hot || edges.length < 240) arrows.push({ kind: edge.kind, hot, d: path });
    else {
      const group = paths.get(edge.kind);
      if (group) group.push(path);
      else paths.set(edge.kind, [path]);
    }
  }
  return { related, arrows, paths: Array.from(paths, ([kind, group]) => ({ kind, d: group.join(' ') })) };
}
