import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { useAgentStore } from '../store/agentStore';
import {
  aggregateThroughput,
  formatDuration,
  sumRuntimeAcrossTiers,
} from '../store/internals/stats';
import { getTranslation, type Lang } from '../utils/i18n';
import { CacheStatsDashboard } from './CacheStatsDashboard';
import { ContextInspectorModal } from './ContextInspectorModal';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { ProjectStatsModal } from './ProjectStatsModal';

type StatsTab = 'cache' | 'project' | 'context';

export interface StatsModalProps {
  workspacePath: string;
  lang?: Lang;
  onClose: () => void;
}

export function StatsModal({
  workspacePath,
  lang,
  onClose,
}: StatsModalProps) {
  const t = getTranslation(lang);
  const [tab, setTab] = useState<StatsTab>('cache');
  const [projectVisited, setProjectVisited] = useState(false);
  const [contextVisited, setContextVisited] = useState(false);
  const [contextLoading, setContextLoading] = useState(false);
  const [contextFailed, setContextFailed] = useState(false);
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [memoryDirty, setMemoryDirty] = useState(false);
  const requestClose = useCallback(() => {
    if (!memoryDirty || window.confirm(t.memoryFileDiscard)) onClose();
  }, [memoryDirty, onClose, t]);
  const { dialogProps, titleId } = useSettingsDialog(requestClose);
  const latestContextSnapshot = useAgentStore((state) => state._latestContextSnapshot);
  const activeSessionId = useAgentStore((state) => state.activeSessionId);
  const conversationStats = useAgentStore((state) => state.conversationStats);

  const tabs = [
    { id: 'cache', label: t.cacheStatsTitle },
    { id: 'project', label: t.projectStatsTitle },
    { id: 'context', label: t.viewContext },
  ] as const;

  const activate = (id: StatsTab) => {
    setTab(id);
    if (id === 'project') setProjectVisited(true);
    if (id === 'context') setContextVisited(true);
  };
  const navigateTabs = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const index = tabs.findIndex(item => item.id === tab);
    let next: number;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      default: return;
    }
    event.preventDefault();
    activate(tabs[next].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  const panel = (id: StatsTab) => ({
    id: `${titleId}-panel-${id}`,
    role: 'tabpanel',
    'aria-labelledby': `${titleId}-tab-${id}`,
    hidden: tab !== id,
    className: tab === id ? 'flex min-h-0 min-w-0 flex-1 flex-col' : 'hidden',
  });

  // 打开统计弹窗时自动重新计算当前会话的上下文快照
  useEffect(() => {
    let cancelled = false;
    setContextLoading(true);
    setContextFailed(false);
    void useAgentStore.getState().computeContextSnapshot().catch(() => {
      if (!cancelled) setContextFailed(true);
    }).finally(() => {
      if (!cancelled) setContextLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, workspacePath, refreshAttempt]);

  const tabClass = (active: boolean) =>
    `rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
      active ? 'bg-accent-soft text-accent-text' : 'text-fg-muted hover:text-fg-soft'
    }`;

  const contextSnapshot =
    latestContextSnapshot && latestContextSnapshot.sessionId === activeSessionId
      ? latestContextSnapshot.snapshot
      : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4 backdrop-blur-sm"
      onClick={requestClose}
    >
      <div
        {...dialogProps}
        className="flex h-[90vh] w-[min(96vw,1280px)] flex-col overflow-hidden rounded-2xl border border-line bg-base shadow-2xl outline-none"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-5 gap-y-1">
            <h2 id={titleId} className="text-sm font-semibold text-fg shrink-0">
              {t.projectStats}
            </h2>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
              <div className="flex items-center gap-1.5" title={t.currentContextLength}>
                <span className="text-fg-muted">{t.currentContextLength}</span>
                <span className="font-mono font-semibold text-accent-text">
                  {contextLoading && !contextSnapshot
                    ? '...'
                    : contextSnapshot
                      ? `~${contextSnapshot.totalTokens.toLocaleString()} ${t.tokensUnit}`
                      : '—'}
                </span>
              </div>
              <div className="flex items-center gap-1.5" title={t.modelRuntimeTip}>
                <span className="text-fg-muted">{t.modelRuntimeLabel}</span>
                <span className="font-mono font-semibold text-accent-text">
                  {formatDuration(sumRuntimeAcrossTiers(conversationStats, 'modelRuntimeMs'))}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-fg-muted">{t.toolRuntimeLabel}</span>
                <span className="font-mono text-fg-soft">
                  {formatDuration(sumRuntimeAcrossTiers(conversationStats, 'toolRuntimeMs'))}
                </span>
              </div>
              <div className="flex items-center gap-1.5" title={t.tokenThroughputTip}>
                <span className="font-mono text-accent-text">
                  {aggregateThroughput(conversationStats, t.tokenThroughputUnit)}
                </span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <div className="flex rounded-lg border border-line bg-raised p-0.5"
              role="tablist" aria-labelledby={titleId} onKeyDown={navigateTabs}>
              {tabs.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  id={`${titleId}-tab-${id}`}
                  aria-controls={`${titleId}-panel-${id}`}
                  aria-selected={tab === id}
                  tabIndex={tab === id ? 0 : -1}
                  onClick={() => activate(id)}
                  className={tabClass(tab === id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={requestClose}
              aria-label={t.appModalClose}
              title={t.appModalClose}
              className="text-lg leading-none text-fg-muted transition-colors hover:text-fg"
            >
              ×
            </button>
          </div>
        </div>

        <div {...panel('cache')}>
          <CacheStatsDashboard
            lang={lang}
            collapsible={false}
            wide
          />
        </div>

        <div {...panel('project')}>
          {projectVisited && <ProjectStatsModal workspacePath={workspacePath} lang={lang} embedded />}
        </div>

        <div {...panel('context')}>
          {contextVisited && <>
            {contextFailed && (
              <div role="alert" className="flex items-center gap-2 px-5 py-3 text-sm text-warn">
                {t.contextRefreshFailed}
                <button type="button" className="rounded-md border border-line px-2 py-1 text-xs text-fg-soft"
                  onClick={() => setRefreshAttempt(n => n + 1)}>{t.onboardingRetry}</button>
              </div>
            )}
            {contextSnapshot || memoryDirty ? (
              <ContextInspectorModal
                key={workspacePath}
                sessionId={activeSessionId ?? undefined}
                emptyMessage={contextFailed ? '' : contextLoading ? t.contextLoading : t.contextInspectorEmpty}
                snapshot={contextSnapshot}
                lang={lang}
                workspacePath={workspacePath || undefined}
                onMemoryDirtyChange={setMemoryDirty}
                embedded
              />
            ) : !contextFailed && (
              <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-10 text-sm text-fg-muted">
                {contextLoading ? t.contextLoading : t.contextInspectorEmpty}
              </div>
            )}
          </>}
        </div>
      </div>
    </div>
  );
}
