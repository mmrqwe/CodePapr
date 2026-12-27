import { useState, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useAppRuntimeStore, type AppInstance } from '../store/appRuntimeStore';
import { useAgentStore } from '../store/agentStore';
import { appCatalogRevision, appChangedSince, appWorkspaceSignal, queueAppOperation } from '../papr/appWorkspaceLifecycle';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { launchAppBackend } from '../tools/appBackendLaunch';
import { getTranslation } from '../utils/i18n';
import type { Lang } from '../utils/i18n';
import { isPluginApp } from '../papr/pluginSurface';
import { deleteWorkspaceApp, stopAppBackendInQueue } from '../papr/appBackend';
import { useAppBackendHealth } from '../papr/useAppBackendHealth';
import { DangerConfirmDialog } from './DangerConfirmDialog';

interface AppDockPanelProps {
  lang?: Lang;
}

function appDisplayTitle(app: AppInstance, lang: Lang | undefined): string {
  if (lang === 'en' && app.manifestJson) {
    try {
      const parsed = JSON.parse(app.manifestJson) as { nameEn?: string };
      if (parsed.nameEn && parsed.nameEn.trim()) return parsed.nameEn.trim();
    } catch {
      /* ignore */
    }
  }
  return app.title;
}

export function AppDockPanel({ lang }: AppDockPanelProps) {
  const t = getTranslation(lang);
  const workspacePath = useAgentStore((state) => state.workspacePath);
  const apps = useAppRuntimeStore((state) => state.apps);
  const openedAppId = useAppRuntimeStore((state) => state.openedAppId);
  useAppBackendHealth(openedAppId ? null : apps);
  const openAppModal = useAppRuntimeStore((state) => state.openAppModal);
  const closeApp = useAppRuntimeStore((state) => state.closeApp);
  const pinPlugin = useAppRuntimeStore((state) => state.pinPlugin);
  const unpinPlugin = useAppRuntimeStore((state) => state.unpinPlugin);
  const pinnedPluginIds = useAppRuntimeStore((state) => state.pinnedPluginIds);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<AppInstance | null>(null);

  const selected = apps.find((a) => a.appId === selectedId) ?? null;
  const hasBackend = !!(selected?.command && selected?.port);
  const isRunning = hasBackend && !!selected?.pid && !!selected?.url;

  // Starting the backend can outlive this panel. Only the original selection
  // may reveal its window, even if another window has since opened and closed.
  const openIntent = useRef(0);
  useLayoutEffect(() => () => { openIntent.current++; }, [workspacePath, openedAppId]);

  useEffect(() => {
    setPendingDelete(null);
    setSelectedId(null);
    setBusy(false);
    setError('');
  }, [workspacePath]);

  const handleSelect = useCallback((appId: string) => {
    if (selectedId !== appId) openIntent.current++;
    setError('');
    setSelectedId(appId);
  }, [selectedId]);

  const startBackendIfNeeded = useCallback(async (app: AppInstance): Promise<boolean> => {
    const needsBackend = !!(app.command && app.port);
    const running = needsBackend && !!app.pid && !!app.url;
    if (!needsBackend || running) return true;
    if (!app.command || app.port == null) return false;
    const scope = appWorkspaceSignal();
    const intent = openIntent.current;
    setBusy(true);
    setError('');
    try {
      await launchAppBackend(
        {
          appId: app.appId,
          command: app.command,
          args: app.args ?? [],
          port: app.port,
          manifestJson: app.manifestJson,
        },
        workspacePath,
      );
      return !scope.aborted && intent === openIntent.current;
    } catch (e) {
      if (!scope.aborted && intent === openIntent.current) setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (!scope.aborted) setBusy(false);
    }
  }, [workspacePath]);

  const open = useCallback(async (app: AppInstance) => {
    if (busy) return;
    if (isPluginApp(app)) {
      if (pinnedPluginIds.includes(app.appId)) unpinPlugin(app.appId);
      else pinPlugin(app.appId);
      return;
    }
    const revision = appCatalogRevision();
    const lifetime = appWorkspaceSignal();
    if (!await startBackendIfNeeded(app) || lifetime.aborted || appChangedSince(app.appId, revision)) return;
    if (useAppRuntimeStore.getState().openedAppId) return;
    openAppModal(app.appId);
  }, [busy, startBackendIfNeeded, openAppModal, pinPlugin, unpinPlugin, pinnedPluginIds]);

  const handleStart = useCallback(async () => {
    if (!selected || !selected.command || !selected.port || isRunning) return;
    await startBackendIfNeeded(selected);
  }, [selected, isRunning, startBackendIfNeeded]);

  const handleStop = useCallback(async () => {
    const pid = selected?.pid;
    if (!selected || !pid) return;
    const scope = appWorkspaceSignal();
    setBusy(true);
    try {
      await queueAppOperation(selected.appId, async () => {
        scope.throwIfAborted();
        if (!useAppRuntimeStore.getState().apps.includes(selected)) return;
        await stopAppBackendInQueue(selected, 'app-dock-stop', { lang });
      });
    } catch (e) {
      if (!scope.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!scope.aborted) setBusy(false);
    }
  }, [lang, selected]);

  const requestDelete = useCallback(() => {
    if (!selected || busy) return;
    setPendingDelete(selected);
  }, [selected, busy]);

  const handleDelete = useCallback(async () => {
    const target = pendingDelete;
    if (!target || !useAppRuntimeStore.getState().apps.includes(target)) {
      setPendingDelete(null);
      return;
    }
    const scope = appWorkspaceSignal();
    setBusy(true);
    setError('');
    try {
      await deleteWorkspaceApp(target, 'app-dock-delete');
    } catch (e) {
      if (scope.aborted) return;
      // N13：删除失败必须可见，且绝不能从 UI 移除该 app——目录仍在磁盘上，
      // 移除只会在下次启动时被扫描回来（"假删除"）。
      const detail = e instanceof Error ? e.message : String(e);
      setError(
        lang === 'en'
          ? `Failed to delete app: ${detail}`
          : lang === 'zh-TW'
            ? `刪除應用失敗：${detail}`
            : `删除应用失败：${detail}`
      );
      setBusy(false);
      setPendingDelete(null);
      return;
    }
    if (selectedId === target.appId) setSelectedId(null);
    closeApp(target.appId);
    setPendingDelete(null);
    setBusy(false);
  }, [pendingDelete, selectedId, closeApp, lang]);

  const selectedIsPlugin = !!(selected && isPluginApp(selected));
  const selectedPinned = !!(selected && pinnedPluginIds.includes(selected.appId));
  const canStart = !!(selected && hasBackend && !isRunning && !busy && !selectedIsPlugin);
  const canOpen = !!(selected && !busy);
  const canStop = !!(selected && isRunning && !busy && !selectedIsPlugin);
  const canDelete = !!(selected && !busy);
  const canExport = !!(selected && !busy);

  const handleExport = useCallback(async () => {
    if (!selected) return;
    const scope = appWorkspaceSignal();
    const revision = appCatalogRevision();
    setBusy(true);
    setError('');
    try {
      const dest = await save({
        defaultPath: `${selected.appId}.zip`,
        filters: [{ name: 'Zip', extensions: ['zip'] }],
      });
      if (!dest || scope.aborted) return;
      await queueAppOperation(selected.appId, async () => {
        if (scope.aborted) return;
        const app = useAppRuntimeStore.getState().apps.find((item) => item.appId === selected.appId);
        if (!app || app.scope !== selected.scope || app.filePath !== selected.filePath ||
            appChangedSince(selected.appId, revision)) {
          throw new Error(lang === 'en' ? 'The app changed. Select it again and retry.'
            : lang === 'zh-TW' ? '應用已變更，請重新選取後再試。' : '应用已变更，请重新选择后再试。');
        }
        await invoke('papr_export_app', { workspacePath, appId: selected.appId, destZip: dest });
      });
    } catch (e) {
      if (scope.aborted) return;
      const detail = e instanceof Error ? e.message : String(e);
      setError(`${t.appExportFailed}: ${detail}`);
    } finally {
      if (!scope.aborted) setBusy(false);
    }
  }, [selected, workspacePath, t.appExportFailed, lang]);

  if (apps.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 text-center">
        <svg viewBox="0 0 48 48" aria-hidden="true" className="mb-3 h-10 w-10 text-slate-700">
          <rect x="6" y="10" width="36" height="28" rx="3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M6 18h36" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="10" cy="14" r="1" fill="currentColor" />
          <circle cx="14" cy="14" r="1" fill="currentColor" />
          <path d="M18 28l4 4 8-8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg>
        <div className="text-xs font-semibold text-fg-muted">{t.appDockEmptyTitle}</div>
        <p className="mt-1.5 max-w-[260px] text-[11px] leading-relaxed text-fg-dim">
          {t.appDockEmptyDesc}
        </p>
      </div>
    );
  }

  const btnBase = 'min-w-6 whitespace-nowrap rounded border px-1.5 py-1.5 text-[11px] font-medium transition-colors';
  const btnActive = (active: boolean) =>
    `${btnBase} ${
      active
        ? 'border-accent-soft bg-accent-soft text-accent-text hover:border-accent hover:text-fg'
        : 'border-line text-fg-dim cursor-not-allowed'
    }`;

  const btnGreen = (active: boolean) =>
    `${btnBase} ${
      active
        ? 'border-ok-bg text-ok hover:border-ok hover:text-fg'
        : 'border-line text-fg-dim cursor-not-allowed'
    }`;

  const btnAmber = (active: boolean) =>
    `${btnBase} ${
      active
        ? 'border-warn-bg text-warn hover:border-warn hover:text-fg'
        : 'border-line text-fg-dim cursor-not-allowed'
    }`;

  const btnRed = (active: boolean) =>
    `${btnBase} ${
      active
        ? 'border-danger-bg text-danger hover:border-danger-bg hover:text-danger'
        : 'border-line text-fg-dim cursor-not-allowed'
    }`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {error && (
        <div role="alert" className="mx-3 mt-2 max-h-[40%] shrink-0 overflow-y-auto rounded border border-danger-bg bg-danger-bg px-2 py-1 text-[10px] text-danger [overflow-wrap:anywhere]">
          {error}
          <button type="button" aria-label={t.appModalClose} onClick={() => setError('')} className="ml-2 text-fg-muted hover:text-fg-soft">×</button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {apps.map((app) => {
          const hasBackend = !!(app.command && app.port);
          const appRunning = hasBackend && !!app.pid && !!app.url;
          const isSelected = app.appId === selectedId;
          const plugin = isPluginApp(app);
          const pinned = pinnedPluginIds.includes(app.appId);
          const statusLabel = plugin
            ? pinned
              ? t.appDockPinned
              : t.appDockReady
            : !hasBackend
            ? t.appDockReady
            : appRunning
              ? t.appDockRunning
              : t.appDockStopped;
          return (
            <button
              type="button"
              key={app.appId}
              aria-pressed={isSelected}
              aria-label={appDisplayTitle(app, lang)}
              aria-description={[statusLabel, plugin && t.appDockPluginBadge, app.scope === 'global' && t.appDockGlobal].filter(Boolean).join(' · ')}
              onClick={() => handleSelect(app.appId)}
              onDoubleClick={() => { void open(app); }}
              className={`flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors ${
                isSelected
                  ? 'bg-accent-soft border-l-2 border-accent'
                  : 'hover:bg-base border-l-2 border-transparent'
              }`}
            >
              <span
                title={statusLabel}
                className={`inline-block h-2 w-2 flex-shrink-0 rounded-full ${
                  plugin
                    ? pinned
                      ? 'bg-accent shadow-[0_0_6px_rgba(99,102,241,0.45)]'
                      : 'bg-fg-muted'
                    : !hasBackend
                    ? 'bg-fg-muted'
                    : appRunning
                      ? 'bg-ok shadow-[0_0_6px_rgba(52,211,153,0.4)]'
                      : 'bg-danger'
                }`}
              />
              <span className="flex-shrink-0 text-sm leading-none">
                {app.icon && app.icon.trim().length > 0 ? app.icon.trim().slice(0, 2) : plugin ? '📌' : '🖥️'}
              </span>
              <span className="truncate text-xs text-fg">{appDisplayTitle(app, lang)}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1">
                {app.scope === 'global' && (
                  <span className="rounded border border-info-bg bg-info-bg px-1 py-0.5 text-[9px] text-info">
                    {t.appDockGlobal}
                  </span>
                )}
                {plugin && (
                  <span className="rounded bg-raised px-1 py-0.5 text-[9px] text-fg-muted">
                    {t.appDockPluginBadge}
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1 border-t border-line px-2 py-2">
        <button type="button" disabled={!canStart} onClick={handleStart} className={btnGreen(canStart)}>
          ▶ {t.appDockRun}
        </button>
        <button type="button" disabled={!canOpen} onClick={() => { if (selected) void open(selected); }} className={btnActive(canOpen)}>
          {selectedIsPlugin ? (selectedPinned ? t.appDockUnpin : t.appDockPin) : t.appDockOpen}
        </button>
        <button type="button" disabled={!canStop} onClick={handleStop} className={btnAmber(canStop)}>
          ■ {t.appDockStop}
        </button>
        <button
          type="button"
          disabled={!canDelete}
          onClick={requestDelete}
          className={btnRed(canDelete)}
          title={t.appDockDelete}
          aria-label={t.appDockDelete}
        >
          🗑
        </button>
        <button
          type="button"
          disabled={!canExport}
          onClick={() => { void handleExport(); }}
          className={btnActive(canExport)}
          title={t.appDockExport}
          aria-label={t.appDockExport}
        >
          ⤓
        </button>
      </div>
      {pendingDelete && (
        <DangerConfirmDialog
          title={(isPluginApp(pendingDelete) ? t.appDockDeleteConfirmTitlePlugin : t.appDockDeleteConfirmTitle).replace(
            '{name}',
            appDisplayTitle(pendingDelete, lang),
          )}
          warning={t.appDockDeleteConfirmBody}
          confirmLabel={t.appDockDeleteConfirmAction}
          cancelLabel={t.appDockDeleteConfirmCancel}
          executing={busy}
          executingLabel={t.appDockDeleteConfirming}
          onConfirm={() => { void handleDelete(); }}
          onCancel={() => { if (!busy) setPendingDelete(null); }}
        />
      )}
    </div>
  );
}
