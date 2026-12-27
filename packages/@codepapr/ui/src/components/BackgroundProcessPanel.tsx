import { useCallback } from 'react';
import { usePreviewStore } from '../store/previewStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import type { BackgroundProcessEntry } from '../tools/workspaceToolHelpers';
import { getTranslation, type Lang } from '../utils/i18n';
import { findPreviewOwner } from '../utils/loopbackPreview';
import { useBackgroundProcesses } from './useBackgroundProcesses';
const TIME_FORMAT_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
};

function formatCommand(process: BackgroundProcessEntry): string {
  return [process.command, ...process.args].join(' ');
}

function toLocale(lang: Lang | undefined): string {
  switch (lang) {
    case 'en':
      return 'en-US';
    case 'zh-TW':
      return 'zh-TW';
    default:
      return 'zh-CN';
  }
}

function formatTime(value: number, lang: Lang | undefined): string {
  return new Date(value).toLocaleTimeString(toLocale(lang), TIME_FORMAT_OPTIONS);
}

interface BackgroundProcessPanelProps {
  workspacePath: string;
  lang?: Lang;
}

export function BackgroundProcessPanel(props: BackgroundProcessPanelProps) {
  return <WorkspaceProcesses key={props.workspacePath} {...props} />;
}

function WorkspaceProcesses({ workspacePath, lang }: BackgroundProcessPanelProps) {
  const t = getTranslation(lang);
  const activePreviewSession = usePreviewStore((state) => state.activePreviewSession);
  const openPreviewSession = usePreviewStore((state) => state.openPreviewSession);
  const activePreviewPid = activePreviewSession?.workspacePath === workspacePath ? activePreviewSession.pid : null;
  const apps = useAppRuntimeStore(state => state.apps);
  const { processes, refresh, isLoading, stop, stopping, error } = useBackgroundProcesses(workspacePath, lang);
  const busy = stopping !== null;

  const confirmStop = (target: BackgroundProcessEntry | 'all') => {
    if (busy) return;
    const rows = target === 'all' ? processes : [target];
    const titles = rows.map(row => findPreviewOwner(apps, row)?.title || (row.appDir && row.command)).filter(Boolean);
    if (titles.length && !window.confirm(t.backgroundProcessStopAppConfirm.replace('{title}', () =>
      [...new Set(titles)].join(lang === 'en' ? ', ' : '、')))) {
      return;
    }
    void stop(target);
  };

  const openPreview = useCallback((process: BackgroundProcessEntry) => {
    if (!process.previewUrl) {
      return;
    }

    openPreviewSession({
      pid: process.pid,
      startedAt: process.startedAt,
      appDir: process.appDir,
      url: process.previewUrl,
      title: formatCommand(process),
      workspacePath,
    });
  }, [openPreviewSession, workspacePath]);

  return (
    <div className="process-panel flex h-full flex-col overflow-y-auto scrollbar-thin">
      <div className="border-b border-line px-1.5 py-1">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
          <div className="flex max-w-full items-center gap-1">
            <span className={`text-xs font-semibold text-fg-muted ${t.backgroundProcessesShort === t.backgroundProcesses ? '' : 'process-title'}`}>
              {t.backgroundProcesses}
            </span>
            {t.backgroundProcessesShort !== t.backgroundProcesses && (
              <span className="process-title-short text-xs font-semibold text-fg-muted" title={t.backgroundProcesses}>{t.backgroundProcessesShort}</span>
            )}
            <span className="shrink-0 rounded-full border border-info-bg px-1 py-0.5 text-[10px] font-semibold text-info">
              {processes.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              title={t.backgroundProcessesRefreshTip}
              disabled={isLoading || busy}
              className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-muted transition-colors
                         hover:border-accent-soft hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t.backgroundProcessesRefresh}
            </button>
            <button
              type="button"
              onClick={() => confirmStop('all')}
              title={t.backgroundProcessesStopAllTip}
              disabled={processes.length === 0 || busy}
              className="rounded-md border border-danger-bg px-2 py-1 text-[10px] font-medium text-danger transition-colors
                         hover:border-danger-bg hover:text-danger disabled:cursor-not-allowed disabled:opacity-50"
            >
              {stopping === 'all' ? t.backgroundProcessesStoppingAll : t.backgroundProcessesStopAll}
            </button>
          </div>
        </div>
      </div>

      <div className="min-h-[2rem] flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable px-1.5">
        {error && (
          <div role="alert" className="rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
            {error}
          </div>
        )}

        {!error && !isLoading && processes.length === 0 && (
          <div className="flex min-h-full items-center justify-center text-center text-xs text-fg-dim">
            {t.backgroundProcessesEmpty}
          </div>
        )}

        <div className="space-y-2 [&:not(:empty)]:pb-3">
          {processes.map((process) => {
            const isStopping = stopping === process.pid;
            const isPreviewing = activePreviewPid === process.pid;

            return (
              <div key={process.pid} className="rounded-xl border border-line bg-base px-3 py-2.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-[11px] text-fg">{formatCommand(process)}</div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-fg-muted">
                      <span>PID {process.pid}</span>
                      <span>
                        {t.backgroundProcessStartedAt}: {formatTime(process.startedAt, lang)}
                      </span>
                      {isPreviewing && (
                        <span className="rounded-full border border-ok-bg px-1.5 py-0.5 text-[9px] font-semibold text-ok">
                          {t.backgroundProcessPreviewing}
                        </span>
                      )}
                    </div>
                    <div className="mt-2 text-[10px] text-fg-muted">
                      {t.backgroundProcessPreviewUrl}: {process.previewUrl ?? t.backgroundProcessNoPreviewUrl}
                    </div>
                    <div className="mt-2 rounded-lg border border-line bg-base px-2 py-2">
                      <div className="mb-1 text-[10px] font-semibold text-fg-muted">{t.backgroundProcessLogTail}</div>
                      <pre className="max-h-24 overflow-auto overscroll-contain scrollbar-thin scrollbar-stable whitespace-pre-wrap break-all font-mono text-[10px] leading-relaxed text-fg-soft">
                        {process.logTail || t.backgroundProcessNoLogs}
                      </pre>
                    </div>
                  </div>

                  <div className="flex flex-shrink-0 flex-col gap-2">
                    <button
                      type="button"
                      onClick={() => openPreview(process)}
                      title={t.backgroundProcessOpenPreview}
                      disabled={!process.previewUrl || isStopping || stopping === 'all'}
                      className="rounded-md border border-info-bg px-2 py-1 text-[10px] font-medium text-info transition-colors
                                 hover:border-info-bg hover:text-info disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isPreviewing ? t.backgroundProcessPreviewing : t.backgroundProcessOpenPreview}
                    </button>
                    <button
                      type="button"
                      onClick={() => confirmStop(process)}
                      title={t.backgroundProcessStop}
                      disabled={busy}
                      className="rounded-md border border-danger-bg px-2 py-1 text-[10px] font-medium text-danger transition-colors
                                 hover:border-danger-bg hover:text-danger disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {isStopping ? t.backgroundProcessStopping : t.backgroundProcessStop}
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
