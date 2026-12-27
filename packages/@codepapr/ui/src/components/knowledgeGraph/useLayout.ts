import { useEffect, useState } from 'react';
import type { GraphData, GraphIndex } from './model';
import type { LayoutRequest, Point } from './layout';

export function layoutRequest(graph: GraphData, index: GraphIndex): LayoutRequest {
  const byId = new Map(graph.nodes.map((node, i) => [node.id, i]));
  return {
    nodes: graph.nodes.map((node) => {
      const parts = node.path.split(/[\\/]/);
      return {
        cluster: parts.length > 1 ? parts[0] : '.',
        radius: (node.kind === 'file' ? 12 : 8) + Math.min(13, Math.sqrt(index.degree(node.id)) * 2.2),
      };
    }),
    links: graph.edges.map(({ from, to }) => ({ source: byId.get(from)!, target: byId.get(to)! })),
  };
}

interface LayoutResult { request: LayoutRequest; points?: Point[]; error?: boolean }

export function useLayout(request: LayoutRequest) {
  const [ready, setReady] = useState<LayoutResult>();
  useEffect(() => {
    if (!request.nodes.length) return;
    let stopped = false;
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopWorker = () => {
      clearTimeout(timer);
      worker?.terminate();
      worker = undefined;
    };
    const fallback = async () => {
      stopWorker();
      try {
        const { layout } = await import('./layout');
        if (!stopped) setReady({ request, points: layout(request) });
      } catch {
        if (!stopped) setReady({ request, error: true });
      }
    };
    try {
      worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
      const fail = () => {
        stopWorker();
        if (!stopped) setReady({ request, error: true });
      };
      timer = setTimeout(fail, 15_000);
      worker.onmessageerror = fail;
      worker.onmessage = ({ data }: MessageEvent<Point[]>) => {
        if (stopped || !worker) return;
        if (!Array.isArray(data) || data.length !== request.nodes.length ||
          data.some((p) => !Number.isFinite(p?.x) || !Number.isFinite(p?.y))) {
          fail();
          return;
        }
        stopWorker();
        setReady({ request, points: data });
      };
      worker.onerror = (event) => {
        event.preventDefault();
        if (!stopped && worker) void fallback();
      };
      worker.postMessage(request);
    } catch {
      void fallback();
    }
    return () => {
      stopped = true;
      stopWorker();
    };
  }, [request]);

  return ready?.request === request ? ready : undefined;
}
