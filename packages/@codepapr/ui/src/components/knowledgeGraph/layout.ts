import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY } from 'd3-force';
import type { SimulationNodeDatum } from 'd3-force';

export interface LayoutRequest {
  nodes: Array<{ cluster: string; radius: number }>;
  links: Array<{ source: number; target: number }>;
}

export interface Point { x: number; y: number }

interface Particle extends SimulationNodeDatum {
  center: Point;
  radius: number;
}

// Keep the worker input small. File contents, tooltips and graph cache metadata
// stay on the UI side. The same topology always starts with the same seed.
export function layout({ nodes, links }: LayoutRequest): Point[] {
  if (!nodes.length) return [];
  const clusters = [...new Set(nodes.map((n) => n.cluster))].sort();
  const ring = Math.sqrt(nodes.length) * 23;
  const centers = new Map(clusters.map((key, i) => {
    const angle = (i / clusters.length) * 2 * Math.PI;
    return [key, { x: ring * Math.cos(angle), y: ring * Math.sin(angle) }];
  }));
  const points: Particle[] = nodes.map(({ cluster, radius }) => ({ center: centers.get(cluster)!, radius }));
  const iterations = nodes.length <= 80 ? 130 : nodes.length <= 500 ? 85 : 58;
  // d3 resolves source and target to objects in place, so pass it its own copy.
  forceSimulation(points).stop()
    .alphaDecay(1 - Math.pow(0.001, 1 / iterations))
    .force('link', forceLink<Particle, { source: number; target: number }>(links.map((l) => ({ ...l })))
      .distance(nodes.length < 20 ? 138 : 92).strength(0.45))
    .force('repel', forceManyBody().strength(-460))
    .force('x', forceX<Particle>((p) => p.center.x).strength(0.12))
    .force('y', forceY<Particle>((p) => p.center.y).strength(0.12))
    .force('space', forceCollide<Particle>((p) => p.radius + (nodes.length < 30 ? 30 : 9)))
    .tick(iterations);
  return points.map(({ x, y }) => ({ x: x!, y: y! }));
}
