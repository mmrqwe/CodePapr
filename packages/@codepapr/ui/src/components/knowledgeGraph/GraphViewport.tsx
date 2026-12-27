import { useMemo, useState } from 'react';
import { GraphDrawing } from './GraphDrawing';
import { geometry, type Geometry } from './drawing';
import type { Labels } from './labels';
import type { GraphData, GraphIndex } from './model';
import { layoutRequest, useLayout } from './useLayout';
import { useViewport } from './useViewport';

interface Controls {
  text: Labels;
  selected?: string;
  matches: ReadonlySet<string>;
  onSelect: (id: string) => void;
}

export function GraphViewport({ graph, index, ...controls }: Controls & { graph: GraphData; index: GraphIndex }) {
  const [retry, setRetry] = useState(0);
  const request = useMemo(() => ({ ...layoutRequest(graph, index), retry }), [graph, index, retry]);
  const ready = useLayout(request);
  const scene = useMemo(() => ready?.points && geometry(graph, request, ready.points), [graph, request, ready]);
  const { text } = controls;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-hidden text-xs text-fg-muted"
      style={{ backgroundImage: 'radial-gradient(var(--border-strong) 0.7px, transparent 0.9px)', backgroundSize: '18px 18px' }}>
      {scene ? <ReadyGraph scene={scene} {...controls} /> : (
        <span role={ready?.error ? 'alert' : 'status'}>
          {!graph.nodes.length ? text.empty : ready?.error ? text.renderError : text.layout}
          {ready?.error && (
            <button type="button" className="ml-2 rounded px-2 py-1 text-accent-text hover:bg-hover"
              onClick={() => setRetry((n) => n + 1)}>{text.refresh}</button>
          )}
        </span>
      )}
    </div>
  );
}

const tool = 'h-8 min-w-8 rounded-md px-2 text-base text-fg-muted hover:bg-hover hover:text-fg';

function ReadyGraph({ text, scene, ...controls }: Controls & { scene: Geometry }) {
  const { view, pan, zoom, reset } = useViewport(scene, controls.selected);
  return (
    <>
      <svg {...pan} data-knowledge-graph="" width="100%" height="100%" aria-label={text.help}
        className="touch-none select-none cursor-grab active:cursor-grabbing"
        onKeyDown={(event) => {
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          if (event.key === '+' || event.key === '=') zoom(1.25);
          else if (event.key === '-') zoom(0.8);
          else if (event.key === '0') reset();
          else return;
          event.preventDefault();
        }}>
        <g transform={'translate(' + view.x + ' ' + view.y + ') scale(' + view.scale + ')'}>
          <GraphDrawing scene={scene} labelSize={Math.max(10, Math.round(11 / view.scale))} {...controls} />
        </g>
      </svg>
      <div className="absolute bottom-3 left-3 flex items-center rounded-lg border border-line bg-raised p-0.5 shadow-sm">
        <button type="button" title={text.zoomOut} aria-label={text.zoomOut} className={tool} onClick={() => zoom(0.8)}>−</button>
        <span className="min-w-11 text-center text-[11px] tabular-nums">{Math.round(view.scale * 100)}%</span>
        <button type="button" title={text.zoomIn} aria-label={text.zoomIn} className={tool} onClick={() => zoom(1.25)}>+</button>
        <button type="button" title={text.fit} aria-label={text.fit} className={tool} onClick={reset}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <path d="M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4" />
          </svg>
        </button>
      </div>
    </>
  );
}
