import { useState, type CSSProperties, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  catColor, formatClock, formatMs, formatTokens, isRealTimestamp,
  type ContextLabels, type RowCat, type TimelineRow,
} from './timeline';

function segmentStyle(cat: RowCat): CSSProperties {
  return {
    background: `linear-gradient(90deg, ${catColor(cat, 0.78)}, ${catColor(cat, 0.42)})`,
  };
}

function thinkingSegmentStyle(): CSSProperties {
  return {
    background: `repeating-linear-gradient(135deg,
      rgba(var(--gantt-think), 0.66) 0px, rgba(var(--gantt-think), 0.66) 5px,
      rgba(var(--gantt-think), 0.3) 5px, rgba(var(--gantt-think), 0.3) 10px)`,
  };
}

interface BarProps {
  row: TimelineRow;
  label: string;
  stage: string;
  t: ContextLabels;
  timeDomain: { minStart: number; span: number } | null;
  axisTotal: number;
  expanded: boolean;
  onToggle: () => void;
}

/** 悬停只更新所在的条形及提示框，不重绘整个上下文和工具参数。 */
export function ContextTimelineBar({ row, label, stage, t, timeDomain, axisTotal, expanded, onToggle }: BarProps) {
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const showBarTip = (e: MouseEvent) => {
    const x = Math.max(0, Math.min(e.clientX + 14, window.innerWidth - 380));
    const y = Math.max(0, Math.min(e.clientY + 16, window.innerHeight - 140));
    setTip(prev => prev && Math.abs(prev.x - x) < 4 && Math.abs(prev.y - y) < 4 ? prev : { x, y });
  };
  const tokens = row.tokens + row.reasoningTokens;
  const hasThinking = row.cat === 'model' && row.reasoningTokens > 0;

  let left: number;
  let width: number;
  let isMarker = false;
  if (timeDomain) {
    if (typeof row.durationMs === 'number' && row.durationMs > 0 && isRealTimestamp(row.timestamp)) {
      left = ((row.timestamp - row.durationMs - timeDomain.minStart) / timeDomain.span) * 100;
      width = Math.max((row.durationMs / timeDomain.span) * 100, 0.2);
    } else if (isRealTimestamp(row.timestamp)) {
      // 无耗时概念的行（用户输入/工具定义）在耗时轴上渲染为时间点标记
      left = ((row.timestamp - timeDomain.minStart) / timeDomain.span) * 100;
      width = 0.2;
      isMarker = true;
    } else {
      return null;
    }
  } else {
    left = axisTotal > 0 ? (row.offset / axisTotal) * 100 : 0;
    width = axisTotal > 0 ? Math.max((tokens / axisTotal) * 100, 0.15) : 0;
  }

  return (
    <>
      <button
        type="button"
        aria-controls={`gantt-detail-${row.key}`}
        aria-expanded={expanded}
        aria-label={`${label} · ${row.toolName ?? row.role} · ${formatTokens(tokens)}`}
        onClick={onToggle}
        onMouseMove={showBarTip}
        onMouseLeave={() => setTip(null)}
        onBlur={() => setTip(null)}
        className={`absolute top-[3px] bottom-[3px] cursor-pointer overflow-hidden border transition-[filter,box-shadow] hover:brightness-125 hover:shadow-[0_0_10px_rgba(255,255,255,0.16)] ${isMarker ? 'rounded-full' : 'rounded-md'}`}
        style={{
          left: `${left}%`,
          width: `${width}%`,
          minWidth: 3,
          borderColor: catColor(row.cat, 0.85),
          zIndex: 10,
        }}
      >
        {isMarker ? (
          <span className="absolute inset-0" style={segmentStyle(row.cat)} />
        ) : hasThinking ? (
          <>
            <span
              className="absolute inset-y-0 left-0 flex items-center overflow-hidden border-r border-white/25 px-1.5"
              style={{ ...thinkingSegmentStyle(), width: `${(row.reasoningTokens / tokens) * 100}%` }}
            />
            <span
              className="absolute inset-y-0 right-0 flex items-center overflow-hidden px-1.5"
              style={{ ...segmentStyle('model'), left: `${(row.reasoningTokens / tokens) * 100}%` }}
            />
          </>
        ) : (
          <span className="absolute inset-0 flex items-center overflow-hidden px-1.5" style={segmentStyle(row.cat)} />
        )}
      </button>
      {tip && createPortal(
        <div role="tooltip"
          className="pointer-events-none fixed z-[60] max-w-[360px] rounded-lg border border-line bg-base px-3 py-2 text-[11px] leading-relaxed text-fg shadow-[0_8px_24px_rgba(0,0,0,0.5)]"
          style={{ left: tip.x, top: tip.y }}
        >
          <p className="font-semibold" style={{ color: catColor(row.cat) }}>
            {label} · {row.role === 'tools' ? t.toolsEstimate : `${row.role}${row.toolName ? ` · ${row.toolName}` : ''}`}
          </p>
          <p className="font-mono text-fg-muted">
            {stage} · {formatTokens(row.tokens)}
            {row.reasoningTokens > 0 ? ` + ${formatTokens(row.reasoningTokens)} ${t.ganttThinking}` : ''}
            {row.durationMs ? ` · ${t.ganttDuration} ${formatMs(row.durationMs)}` : ''}
          </p>
          {isRealTimestamp(row.timestamp) ? (
            <p className="font-mono text-fg-dim">{t.ganttAt} {formatClock(row.timestamp)}</p>
          ) : null}
        </div>,
        document.body,
      )}
    </>
  );
}
