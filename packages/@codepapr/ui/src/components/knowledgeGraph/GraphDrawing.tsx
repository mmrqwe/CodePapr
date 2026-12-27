import { memo, useId, useMemo, useState } from 'react';
import { EDGE_COLORS, edgePaths, labelPositions, nodeName, type Geometry } from './drawing';

interface Props {
  scene: Geometry;
  labelSize: number;
  selected?: string;
  matches: ReadonlySet<string>;
  onSelect: (id: string) => void;
}

export const GraphDrawing = memo(function GraphDrawing({ scene, labelSize, selected, matches, onSelect }: Props) {
  const marker = useId();
  const [hover, setHover] = useState<string>();
  const [keyboard, setKeyboard] = useState<string>();
  const active = hover ?? keyboard ?? selected;
  const { related, arrows, paths } = edgePaths(scene.edges, active);
  const large = scene.nodes.length > 60;
  const fontSize = Math.max(11.5, Math.min(90, labelSize));
  const labels = useMemo(() => labelPositions(scene, fontSize), [scene, fontSize]);
  const tabStop = keyboard ?? selected ?? scene.nodes[0]?.node.id;

  return (
    <>
      <defs>
        {Object.entries(EDGE_COLORS).map(([kind, color]) => (
          <marker key={kind} id={marker + kind} markerWidth="6" markerHeight="6" refX="6" refY="3" orient="auto">
            <path d="M0 0L6 3L0 6L1.5 3Z" fill={color} />
          </marker>
        ))}
      </defs>
      <g fill="none" pointerEvents="none">
        {paths.map(({ kind, d }) => (
          <path key={kind} d={d} stroke={EDGE_COLORS[kind]} opacity={active ? 0.12 : 0.5} strokeWidth={1.4} />
        ))}
        {arrows.map(({ kind, d, hot }, i) => (
          <path key={i} d={d} stroke={EDGE_COLORS[kind]} opacity={hot ? 1 : active ? 0.16 : 0.8}
            strokeWidth={hot ? 2.25 : 1.5} strokeDasharray={kind === 'implements' ? '5 3' : undefined}
            markerEnd={'url(#' + marker + kind + ')'} />
        ))}
      </g>
      {scene.nodes.map(({ node, color, point, radius }, i) => {
        const id = node.id;
        const hit = matches.has(id);
        const hot = id === active || id === selected;
        const dim = !hot && !hit && (active ? !related.has(id) : matches.size > 0);
        const labeled = hot || (hit && matches.size < 16) || (related.has(id) && related.size < 16) ||
          (labels.has(id) && !(large && dim));
        const name = nodeName(node);
        return (
          <g key={id} transform={'translate(' + point.x + ' ' + point.y + ')'}
            role="button" tabIndex={id === tabStop ? 0 : -1} aria-label={name} aria-pressed={id === selected}
            opacity={dim ? 0.26 : 1} className="cursor-pointer outline-none"
            onPointerEnter={() => setHover(id)} onPointerLeave={() => setHover(undefined)}
            onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) setKeyboard(id); }}
            onBlur={() => setKeyboard(undefined)}
            onClick={() => onSelect(id)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onSelect(id);
              } else if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
                event.preventDefault();
                const step = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 1;
                const nodes = event.currentTarget.parentNode!.querySelectorAll<SVGGElement>('[role="button"]');
                nodes[(i + step + nodes.length) % nodes.length]?.focus({ preventScroll: true });
              }
            }}>
            <title>{node.symbol?.signature ? name + '\n' + node.symbol.signature : name}</title>
            <rect x={-radius - 4} y={-radius - 4} width={radius * 2 + 8}
              height={radius * 2 + (labeled && !large ? fontSize + 15 : 8)} fill="transparent" />
            {(hot || hit || node.entryPoint) && (
              <circle r={radius + 4} fill="none" stroke={hit ? 'var(--accent)' : color}
                strokeWidth={hot ? 3 : 1.5} opacity={hot || hit ? 1 : 0.7} />
            )}
            <circle r={radius} fill={color} stroke="var(--bg-base)" strokeWidth="1.5" />
            {node.kind === 'symbol' && <circle r={radius * 0.57} fill="var(--bg-base)" />}
            {labeled && (
              <text y={radius + fontSize + 5} fontSize={fontSize} fontWeight={hot || hit ? 700 : 500}
                fill="var(--foreground)" textAnchor="middle" stroke="var(--bg-base)" strokeWidth={fontSize * 0.3}
                style={{ paintOrder: 'stroke', pointerEvents: large ? 'none' : 'visiblePainted' }}>
                {node.label.length > 24 && !hot ? node.label.slice(0, 21) + '…' : node.label}
              </text>
            )}
          </g>
        );
      })}
    </>
  );
});
