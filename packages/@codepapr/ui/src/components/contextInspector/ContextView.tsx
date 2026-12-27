import { preferredScrollBehavior } from '../../utils/chatScroll';
import { memo, useMemo, useState } from 'react';
import type { ContextStage, IContextSnapshot } from '@codepapr/types';
import {
  catColor, contextStages, formatClock, formatMs, formatTokens, isRealTimestamp, previewContextRow, timelineRows,
  type ContextLabels, type RowCat,
} from './timeline';
import { ContextTimelineBar } from './ContextTimelineBar';

interface StageStyle {
  dot: string;
  badge: string;
}

const STAGE_STYLES: Record<ContextStage, StageStyle> = {
  'stable-prefix': {
    dot: 'bg-accent',
    badge: 'bg-accent-soft text-accent-text',
  },
  'session-state': {
    dot: 'bg-warn',
    badge: 'bg-warn-bg text-warn',
  },
  conversation: {
    dot: 'bg-slate-400',
    badge: 'bg-slate-600/20 text-fg-soft',
  },
};

const STAGE_ORDER: ContextStage[] = ['stable-prefix', 'session-state', 'conversation'];

function formatAxisTokens(value: number): string {
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(2)}k`;
  return value.toLocaleString();
}

function formatTimeSpan(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds >= 60) return `${Math.floor(totalSeconds / 60)}m${totalSeconds % 60}s`;
  return `${totalSeconds}s`;
}

export const ContextView = memo(function ContextView({ snapshot, t, visible }: {
  snapshot: IContextSnapshot;
  t: ContextLabels;
  visible: boolean;
}) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set());
  const [hiddenCats, setHiddenCats] = useState<Set<RowCat>>(new Set());
  const [axisMode, setAxisMode] = useState<'token' | 'time'>('token');
  const stageLabels = contextStages(t);
  const categories: Record<RowCat, string> = { user: t.ganttCatUser, model: t.ganttCatModel, tool: t.ganttCatTool };
  const rows = useMemo(() => timelineRows(snapshot), [snapshot]);
  const axisTotal = useMemo(() => {
    const last = rows[rows.length - 1];
    if (!last) return 0;
    return last.offset + last.tokens + last.reasoningTokens;
  }, [rows]);

  // 真实耗时域：以「带耗时测量」的消息为锚（assistant=生成耗时，tool=执行耗时），
  // 用户消息无耗时概念，作为时间点标记参与域扩展。没有任何耗时数据时不可用。
  const timeDomain = useMemo(() => {
    let minStart = Infinity;
    let maxEnd = 0;
    let measured = false;
    for (const row of rows) {
      if (!isRealTimestamp(row.timestamp)) continue;
      const duration = row.durationMs ?? 0;
      const start = duration > 0 ? row.timestamp - duration : row.timestamp;
      if (duration > 0) measured = true;
      if (start < minStart) minStart = start;
      if (row.timestamp > maxEnd) maxEnd = row.timestamp;
    }
    const span = maxEnd - minStart;
    if (!measured || span <= 0 || !Number.isFinite(span)) return null;
    return { minStart, span };
  }, [rows]);

  const effectiveMode: 'token' | 'time' = axisMode === 'time' && timeDomain ? 'time' : 'token';

  const axisTicks = useMemo(() => {
    const points = [0, 20, 40, 60, 80, 100];
    if (effectiveMode === 'time' && timeDomain) {
      return points.map((p) => ({ p, label: formatTimeSpan((timeDomain.span * p) / 100) }));
    }
    return points.map((p) => ({ p, label: formatAxisTokens((axisTotal * p) / 100) }));
  }, [axisTotal, effectiveMode, timeDomain]);

  if (!visible) return null;

  const toggleKey = (key: string, scroll: boolean): void => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    if (scroll) {
      const el = document.getElementById(`gantt-detail-${key}`);
      el?.scrollIntoView?.({ behavior: preferredScrollBehavior(), block: 'nearest' });
    }
  };

  const setAll = (expand: boolean): void => {
    setExpandedKeys(expand ? new Set(rows.map((row) => row.key)) : new Set());
  };

  const detailRows = rows.map((row) => {
    const style = STAGE_STYLES[row.stage];
    const expanded = expandedKeys.has(row.key);
    const hidden = hiddenCats.has(row.cat);
    const isToolsRow = row.role === 'tools';

    const header = (
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => toggleKey(row.key, false)}
        className="flex min-h-[36px] w-full items-center gap-2.5 px-3 py-1.5 text-left transition-colors hover:bg-hover"
      >
        <span className={`w-3.5 flex-shrink-0 text-[10px] text-fg-dim transition-transform ${expanded ? 'rotate-90' : ''}`}>▶</span>
        <span
          className="flex-shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold"
          style={{ background: catColor(row.cat, 0.15), color: catColor(row.cat) }}
        >
          {categories[row.cat]}
        </span>
        <span className="flex-shrink-0 font-mono text-[11px] text-fg-muted">
          {isToolsRow ? t.toolsEstimate : row.role}
          {row.toolName ? ` · ${row.toolName}` : ''}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-fg-muted">
          {isToolsRow
            ? snapshot.toolNames.join(', ')
            : previewContextRow(row, t.contextTools)}
        </span>
        <span className="flex-shrink-0 font-mono text-[10px] text-fg-dim">
          {row.reasoningTokens > 0
            ? `${(row.tokens + row.reasoningTokens).toLocaleString()} tok (${row.reasoningTokens.toLocaleString()}${t.ganttThinking}+${row.tokens.toLocaleString()}${t.ganttResponse})`
            : formatTokens(row.tokens)}
        </span>
      </button>
    );

    const body = expanded && (
      <div className="px-3 pb-2.5 pl-9">
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-fg-dim">
          <span className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${style.badge}`}>
            {stageLabels[row.stage]}
          </span>
          {isRealTimestamp(row.timestamp) ? (
            <span>{t.ganttAt} {formatClock(row.timestamp)}</span>
          ) : null}
          {row.durationMs ? (
            <span>{t.ganttDuration} {formatMs(row.durationMs)}</span>
          ) : null}
          <span>
            {formatTokens(row.tokens)} {row.reasoningTokens > 0 ? `+ ${formatTokens(row.reasoningTokens)} ${t.ganttThinking}` : ''}
          </span>
        </div>
        {isToolsRow ? (
          <div className="overflow-hidden rounded-lg border border-line bg-base">
            <div className="divide-y divide-white/5">
              {(snapshot.toolDefinitions ?? snapshot.toolNames.map((n) => ({ name: n, description: '', parameters: null }))).map((td) => {
                const toolExpanded = expandedTools.has(td.name);
                return (
                  <div key={td.name}>
                    <button
                      type="button"
                      aria-expanded={toolExpanded}
                      onClick={() => setExpandedTools((prev) => {
                        const next = new Set(prev);
                        if (next.has(td.name)) next.delete(td.name); else next.add(td.name);
                        return next;
                      })}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-hover"
                    >
                      <span className={`text-[10px] text-fg-dim transition-transform ${toolExpanded ? 'rotate-90' : ''}`}>▶</span>
                      <span className="font-mono text-xs font-medium text-accent-text">{td.name}</span>
                      {td.description && (
                        <span className="min-w-0 flex-1 truncate text-[11px] text-fg-muted">{td.description}</span>
                      )}
                    </button>
                    {toolExpanded && td.parameters != null && (
                      <pre className="whitespace-pre-wrap break-words bg-overlay px-4 py-2 text-[10px] leading-relaxed text-fg-muted">
                        {JSON.stringify(td.parameters, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <>
            {row.reasoningContent ? (
              <>
                <p className="mb-1 text-[10px] font-semibold tracking-wide" style={{ color: 'rgb(var(--gantt-think))' }}>
                  {t.ganttThinking}
                </p>
                <pre
                  className="mb-2 max-h-36 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-dashed p-2.5 text-[11px] leading-relaxed scrollbar-thin"
                  style={{ borderColor: 'rgba(var(--gantt-think), 0.4)', background: 'rgba(var(--gantt-think), 0.06)', color: 'rgb(var(--gantt-think))' }}
                >
                  {row.reasoningContent}
                </pre>
              </>
            ) : null}
            <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-base p-2.5 text-xs leading-relaxed text-fg-soft scrollbar-thin">
              {row.content || ' '}
            </pre>
          </>
        )}
      </div>
    );

    return (
      <div
        key={row.key}
        id={`gantt-detail-${row.key}`}
        className={`overflow-hidden rounded-xl border border-line bg-base transition-opacity ${hidden ? 'opacity-35' : ''}`}
        style={{ borderLeft: `3px solid ${catColor(row.cat, 0.9)}` }}
      >
        {header}
        {body}
      </div>
    );
  });

  return (
    <>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-raised px-5 py-2.5">
        <span className="text-xs font-semibold text-fg">
          {t.currentContextLength}{' '}
          <span className="font-mono text-accent-text">
            {formatTokens(snapshot.totalTokens)} {t.tokensUnit}
          </span>
        </span>
        {STAGE_ORDER.map((stage) => (
          <span key={stage} className="flex items-center gap-1.5 text-[11px] text-fg-muted">
            <span className={`inline-block h-2 w-2 rounded-full ${STAGE_STYLES[stage].dot}`} />
            {stageLabels[stage]}
            <span className="font-mono text-fg-muted">
              {formatTokens(snapshot.tokensByStage[stage])}
            </span>
          </span>
        ))}
        <span className="ml-auto text-[11px] text-fg-dim">
          {t.roundsLabel} {snapshot.round} · {snapshot.model}
        </span>
      </div>

      {/* ── PR1：Surface / Compaction 观测（ADR-001/005） ── */}
      {snapshot.contextSurface ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line bg-raised px-5 py-2">
          <span className="text-[11px] text-fg-muted">
            {t.contextSurfaceGeneration}{' '}
            <span className="font-mono text-fg-soft">
              {snapshot.contextSurface.generation ?? '—'}
            </span>
          </span>
          <span className="text-[11px] text-fg-muted">
            {t.contextSurfaceNodes}{' '}
            <span className="font-mono text-fg-soft">
              {snapshot.contextSurface.nodeCount}
            </span>
            {Object.keys(snapshot.contextSurface.nodeKinds).length > 0 && (
              <span className="font-mono text-fg-dim">
                {' '}
                (
                {Object.entries(snapshot.contextSurface.nodeKinds)
                  .map(([kind, count]) => `${kind}:${count}`)
                  .join(' · ')}
                )
              </span>
            )}
          </span>
          {snapshot.contextSurface.latestCompaction ? (
            (() => {
              const c = snapshot.contextSurface.latestCompaction;
              return (
                <>
                  <span className="text-[11px] text-fg-muted">
                    {t.contextSurfaceLatestCompaction}{' '}
                    <span
                      className={`font-mono ${
                        c.status === 'completed' ? 'text-fg-soft' : 'text-warning-text'
                      }`}
                    >
                      {c.status}
                    </span>{' '}
                    <span className="font-mono text-fg-dim">
                      ({c.trigger} · {c.summaryMode}
                      {c.summaryModel ? ` · ${c.summaryModel}` : ''})
                    </span>
                  </span>
                  <span className="text-[11px] text-fg-muted">
                    <span className="font-mono text-fg-soft">
                      gen {c.sourceGeneration} → {c.targetGeneration ?? '—'}
                    </span>{' '}
                    <span className="font-mono text-fg-dim">
                      {c.estimatedTokensBefore != null && c.estimatedTokensAfter != null
                        ? `${formatTokens(c.estimatedTokensBefore)} → ${formatTokens(c.estimatedTokensAfter)} ${t.tokensUnit}`
                        : `${c.sourceMessageCount} → ${c.retainedMessageCount} msg`}
                    </span>
                  </span>
                </>
              );
            })()
          ) : (
            <span className="text-[11px] text-fg-dim">{t.contextSurfaceNoCompaction}</span>
          )}
        </div>
      ) : null}

      {/* ── 甘特图 ── */}
      <div className="border-b border-line bg-raised px-5 py-3">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p className="text-xs font-semibold text-accent-text">{t.ganttTimeline}</p>
          <span className="flex rounded-md border border-line p-0.5">
            <button
              type="button"
              aria-pressed={effectiveMode === 'token'}
              onClick={() => setAxisMode('token')}
              className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors ${
                effectiveMode === 'token'
                  ? 'bg-accent-soft text-accent-text'
                  : 'text-fg-muted hover:text-fg-soft'
              }`}
            >
              {t.ganttAxisToken}
            </button>
            <button
              type="button"
              aria-pressed={effectiveMode === 'time'}
              onClick={() => setAxisMode('time')}
              disabled={!timeDomain}
              title={timeDomain ? undefined : t.ganttTimeUnavailableTip}
              className={`rounded px-2 py-0.5 text-[10px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                effectiveMode === 'time'
                  ? 'bg-accent-soft text-accent-text'
                  : 'text-fg-muted hover:text-fg-soft'
              }`}
            >
              {t.ganttAxisTime}
            </button>
          </span>
          <span className="text-[10px] text-fg-dim">{t.ganttTimelineHint}</span>
          <span className="ml-auto flex items-center gap-2">
            {(['user', 'model', 'tool'] as RowCat[]).map((cat) => {
              const off = hiddenCats.has(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  aria-pressed={!off}
                  onClick={() => setHiddenCats((prev) => {
                    const next = new Set(prev);
                    if (next.has(cat)) next.delete(cat); else next.add(cat);
                    return next;
                  })}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-opacity ${off ? 'opacity-40' : ''}`}
                  style={{
                    color: catColor(cat),
                    borderColor: catColor(cat, 0.4),
                    background: catColor(cat, 0.12),
                  }}
                >
                  <span
                    className="inline-block h-2 w-2 rounded-sm"
                    style={cat === 'model' ? { background: 'linear-gradient(90deg, rgb(var(--gantt-think)) 50%, rgb(var(--gantt-body)) 50%)' } : { background: catColor(cat) }}
                  />
                  {categories[cat]}
                  {cat === 'model' ? ` (${t.ganttThinking}+${t.ganttResponse})` : ''}
                </button>
              );
            })}
          </span>
        </div>
        <p className="mb-2 text-[10px] text-fg-dim">{t.ganttLegendHint}</p>

        <div className="overflow-x-auto scrollbar-thin">
          <div className="relative min-w-[720px]">
            {/* 横轴 */}
            <div className="flex h-[22px] items-stretch">
              <div className="sticky left-0 z-20 w-[200px] flex-shrink-0 bg-raised" />
              <div className="relative flex-1 border-l border-line">
                {axisTicks.map((tick) => (
                  <span
                    key={tick.p}
                    className="absolute top-0 -translate-x-1/2 font-mono text-[10px] text-fg-dim"
                    style={{ left: `${tick.p}%` }}
                  >
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>

            {/* 三条泳道 */}
            {(['user', 'model', 'tool'] as RowCat[]).map((cat) => {
              if (hiddenCats.has(cat)) return null;
              return (
                <div key={cat} className="flex h-[30px] items-stretch">
                  <div className="sticky left-0 z-20 flex w-[200px] flex-shrink-0 items-center gap-1.5 bg-raised pr-3 shadow-[6px_0_8px_-8px_rgba(0,0,0,0.6)]">
                    <span className="inline-block h-2.5 w-2.5 flex-shrink-0 rounded-sm" style={{ background: catColor(cat) }} />
                    <span className="truncate text-[11px] text-fg-muted">{categories[cat]}</span>
                  </div>
                  <div className="relative flex-1">
                    {rows.filter((row) => row.cat === cat).map((row) => (
                      <ContextTimelineBar
                        key={row.key}
                        row={row} t={t} label={categories[cat]} stage={stageLabels[row.stage]}
                        timeDomain={effectiveMode === 'time' ? timeDomain : null}
                        axisTotal={axisTotal}
                        expanded={expandedKeys.has(row.key)}
                        onToggle={() => toggleKey(row.key, true)}
                      />
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* ── 明细列表 ── */}
      <div className="flex min-h-0 flex-1 flex-col bg-base">
        <div className="flex items-center gap-2 border-b border-line px-5 py-2.5">
          <p className="text-xs font-semibold text-fg-soft">{t.ganttDetails}</p>
          <span className="text-[10px] text-fg-dim">{t.ganttDetailsHint}</span>
          <span className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setAll(true)}
              className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-muted transition-colors hover:border-accent-soft hover:text-fg"
            >
              {t.ganttExpandAll}
            </button>
            <button
              type="button"
              onClick={() => setAll(false)}
              className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-muted transition-colors hover:border-accent-soft hover:text-fg"
            >
              {t.ganttCollapseAll}
            </button>
          </span>
        </div>
        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable bg-base p-4">
          {rows.length === 0 ? (
            <p className="py-10 text-center text-xs text-fg-muted">{t.contextInspectorEmpty}</p>
          ) : (
            detailRows
          )}
        </div>
      </div>
    </>
  );
});
