import { useMemo, type ReactNode } from 'react';
import type { CircularDependency, ProjectGraphNode } from '@codepapr/core';
import { getTranslation } from '../utils/i18n';
import { computeProjectGraphInsights } from '../utils/projectGraphInsights';
import { useWorkspaceGraph, type WorkspaceGraphInput } from './insights/useWorkspaceGraph';

interface WorkspaceInsightPanelProps extends WorkspaceGraphInput {
  selectedPath: string | null;
  onSelectPath: (path: string) => void;
  onNavigateToLocation?: (location: { path: string; line: number; column: number }) => void;
}

const INSIGHT_ITEM_CLASS =
  'flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[10px] text-fg-soft transition-colors hover:bg-base';

function InsightSection({
  title,
  tip,
  count,
  badgeClass,
  children,
}: {
  title: string;
  tip: string;
  count: number;
  badgeClass: string;
  children: ReactNode;
}) {
  return (
    <div>
      <div className="mb-1 flex items-center justify-between gap-1" title={tip}>
        <span className="truncate text-[10px] font-semibold uppercase tracking-[0.12em] text-fg-muted">
          {title}
        </span>
        <span
          className={`shrink-0 rounded-full px-1.5 py-0.5 text-[9px] tabular-nums ${
            count > 0 ? badgeClass : 'border border-ok-bg bg-ok-bg text-ok'
          }`}
        >
          {count > 0 ? count : '✓'}
        </span>
      </div>
      {children}
    </div>
  );
}

function InsightFileList({
  items,
  emptyText,
  onPick,
}: {
  items: ProjectGraphNode[];
  emptyText: string;
  onPick: (path: string, line?: number) => void;
}) {
  if (items.length === 0) {
    return <div className="px-1.5 text-[10px] text-fg-dim">{emptyText}</div>;
  }
  return (
    <div className="flex flex-col gap-0.5">
      {items.map(({ id, kind, label, path, symbol }) => {
        const location = symbol?.line ? `${path}:L${symbol.line}` : path;
        const name = kind === 'symbol' ? `${label} · ${location}` : location;
        return (
          <button key={id} type="button" onClick={() => onPick(path, symbol?.line)}
            title={name} className={INSIGHT_ITEM_CLASS}>
            <span className="truncate">{name}</span>
          </button>
        );
      })}
    </div>
  );
}

export function WorkspaceInsightPanel(props: WorkspaceInsightPanelProps) {
  return <WorkspaceInsights key={props.workspacePath} {...props} />;
}

function WorkspaceInsights(props: WorkspaceInsightPanelProps) {
  const { lang, onSelectPath, onNavigateToLocation } = props;
  const t = getTranslation(lang);
  const { graph: projectGraph, error, progress: projectGraphProgress, refresh, cancel } = useWorkspaceGraph(props);
  const isLoading = !!projectGraphProgress;
  const projectGraphInsights = useMemo(
    () => (projectGraph ? computeProjectGraphInsights(projectGraph) : null),
    [projectGraph],
  );

  function openSource(path: string, line?: number) {
    if (line && onNavigateToLocation) {
      onNavigateToLocation({ path, line, column: 1 });
    } else {
      onSelectPath(path);
    }
  }

  function handleInsightCycleClick(cycle: CircularDependency) {
    const firstFile = cycle.files[0];
    if (firstFile) onSelectPath(firstFile);
  }

  return (
    <section aria-label={t.graphInsightsTitle} className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable p-3">
        {projectGraphProgress && (
          <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
            <div role="status" className="text-xs text-accent-text">
              {({
                'reading-files': t.workspaceProjectGraphProgressFiles,
                'resolving-symbols': t.workspaceProjectGraphProgressSymbols,
                building: t.workspaceProjectGraphProgressBuilding,
                enriching: t.workspaceProjectGraphProgressEnriching,
              })[projectGraphProgress.phase]}
            </div>
            <progress className="h-1.5 w-32 accent-[var(--accent)]" max={projectGraphProgress.total}
              value={projectGraphProgress.current} aria-label={t.workspaceInsightsLoading} />
            <button type="button" onClick={cancel} className="rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover">
              {t.cancel}
            </button>
          </div>
        )}

        {!isLoading && error && (
          <div className="rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
            <p>{t.workspaceInsightsUnavailable} · {error}</p>
            <button type="button" className="mt-2 rounded-md border border-line px-2 py-1 hover:bg-hover"
              onClick={refresh}>{t.workspaceInsightsRefresh}</button>
          </div>
        )}

        {!isLoading && !error && (
          <div className="flex min-h-full flex-col space-y-3">
            <div className="flex min-h-0 flex-1 flex-col rounded-xl border border-line bg-base p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-[0.15em] text-fg-muted">
                    {t.graphInsightsTitle}
                  </span>
                  {projectGraph?.truncated && (
                    <span className="text-[10px] text-warn">{t.workspaceProjectGraphTruncated}</span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={refresh}
                    disabled={isLoading}
                    className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-muted transition-colors hover:border-accent-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {t.workspaceInsightsRefresh}
                  </button>
                </div>
              </div>

              {!projectGraphInsights ? (
                <div className="mt-3 text-xs text-fg-dim">{t.workspaceProjectGraphEmpty}</div>
              ) : (
                <div className="mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable pr-1">
                  <InsightSection
                    title={t.graphInsightsCircular}
                    tip={t.graphInsightsCircularTip}
                    count={projectGraphInsights.circularDeps.total}
                    badgeClass="border border-danger-bg bg-danger-bg text-danger"
                  >
                    {projectGraphInsights.circularDeps.total === 0 ? (
                      <div className="px-1.5 text-[10px] text-fg-dim">{t.graphInsightsNone}</div>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {projectGraphInsights.circularDeps.cycles.slice(0, 10).map((cycle, idx) => (
                          <button
                            key={`${cycle.files.join('|')}|${idx}`}
                            type="button"
                            onClick={() => handleInsightCycleClick(cycle)}
                            title={cycle.files.join(' → ')}
                            className={INSIGHT_ITEM_CLASS}
                          >
                            <span className="truncate">{cycle.files.map((f) => f.split('/').pop()).join(' → ')}</span>
                          </button>
                        ))}
                        {projectGraphInsights.circularDeps.total > 10 && (
                          <div className="px-1.5 text-[9px] text-fg-dim">+{projectGraphInsights.circularDeps.total - 10}</div>
                        )}
                      </div>
                    )}
                  </InsightSection>

                  <InsightSection
                    title={t.graphInsightsDeadCode}
                    tip={t.graphInsightsDeadCodeTip}
                    count={projectGraphInsights.deadCode.total}
                    badgeClass="border border-warn-bg bg-warn-bg text-warn"
                  >
                    {projectGraphInsights.deadCode.total === 0 && projectGraphInsights.deadCode.candidateTotal === 0 ? (
                      <div className="px-1.5 text-[10px] text-fg-dim">{t.graphInsightsNone}</div>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {projectGraphInsights.deadCode.unusedSymbols.slice(0, 24).map((s) => (
                          <button
                            key={s.id}
                            type="button"
                            onClick={() => openSource(s.path, s.line)}
                            title={`${s.path}:${s.line}`}
                            className={INSIGHT_ITEM_CLASS}
                          >
                            <span className="shrink-0 rounded bg-control px-1 text-[8px] uppercase text-fg-muted">{s.kind}</span>
                            <span className="truncate">{s.name}</span>
                            <span className="ml-auto shrink-0 text-[9px] text-fg-dim">{s.path.split('/').pop()}:L{s.line}</span>
                          </button>
                        ))}
                        {projectGraphInsights.deadCode.exportedCandidates.slice(0, 6).map((s) => (
                          <button
                            key={`export:${s.id}`}
                            type="button"
                            onClick={() => openSource(s.path, s.line)}
                            title={`${s.path}:${s.line} (${s.reason})`}
                            className={INSIGHT_ITEM_CLASS}
                          >
                            <span className="shrink-0 text-warn">★</span>
                            <span className="shrink-0 rounded bg-control px-1 text-[8px] uppercase text-fg-muted">{s.kind}</span>
                            <span className="truncate">{s.name}</span>
                            <span className="ml-auto shrink-0 text-[9px] text-fg-dim">{s.path.split('/').pop()}:L{s.line}</span>
                          </button>
                        ))}
                        {projectGraphInsights.deadCode.total > 24 && (
                          <div className="px-1.5 text-[9px] text-fg-dim">+{projectGraphInsights.deadCode.total - 24}</div>
                        )}
                      </div>
                    )}
                  </InsightSection>

                  <InsightSection
                    title={t.graphInsightsHubs}
                    tip={t.graphInsightsHubsTip}
                    count={projectGraphInsights.hubs.length}
                    badgeClass="border border-accent-soft bg-accent-soft text-accent-text"
                  >
                    {projectGraphInsights.hubs.length === 0 ? (
                      <div className="px-1.5 text-[10px] text-fg-dim">{t.graphInsightsNone}</div>
                    ) : (
                      <div className="flex flex-col gap-0.5">
                        {projectGraphInsights.hubs.map((hub) => (
                          <button
                            key={hub.nodeId}
                            type="button"
                            onClick={() => onSelectPath(hub.path)}
                            title={hub.path}
                            className={INSIGHT_ITEM_CLASS}
                          >
                            <span className="truncate">{hub.path}</span>
                            <span className="ml-auto shrink-0 text-[9px] text-fg-dim">{t.graphInsightsInDegree} {hub.inDegree}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </InsightSection>

                  <InsightSection
                    title={t.graphInsightsTestGaps}
                    tip={t.graphInsightsTestGapsTip}
                    count={projectGraphInsights.testGaps.length}
                    badgeClass="border border-orange-500/40 bg-orange-500/10 text-orange-300"
                  >
                    <InsightFileList
                      items={projectGraphInsights.testGaps}
                      emptyText={t.graphInsightsNone}
                      onPick={openSource}
                    />
                  </InsightSection>

                  <InsightSection
                    title={t.graphInsightsOrphans}
                    tip={t.graphInsightsOrphansTip}
                    count={projectGraphInsights.orphans.length}
                    badgeClass="border border-line bg-raised text-fg-soft"
                  >
                    <InsightFileList
                      items={projectGraphInsights.orphans}
                      emptyText={t.graphInsightsNone}
                      onPick={openSource}
                    />
                  </InsightSection>

                  <InsightSection
                    title={t.graphInsightsEntryPoints}
                    tip={t.graphInsightsEntryPointsTip}
                    count={projectGraphInsights.entryPoints.total}
                    badgeClass="border border-ok-bg bg-ok-bg text-ok"
                  >
                    <InsightFileList
                      items={projectGraphInsights.entryPoints.entries}
                      emptyText={t.graphInsightsNone}
                      onPick={openSource}
                    />
                  </InsightSection>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
