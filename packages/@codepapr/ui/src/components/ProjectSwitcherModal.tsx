import { useLayoutEffect, useRef, useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { getWorkspaceSelectionRevision, useAgentStore } from '../store/agentStore';
import { sortRecentWorkspaces } from '../store/internals/recentWorkspaces';
import { workspacePathKey } from '../utils/workspaceIdentity';
import { recentWorkspaceError, updateRecentWorkspaces, type RecentWorkspaceEdit } from '../utils/recentWorkspaceStorage';
import { settingsUnavailableMessage } from '../utils/settingsFormStorage';
import { getTranslation } from '../utils/i18n';
import { toast } from '../store/toastStore';
import { useSettingsDialog } from './settings/useSettingsDialog';
import { useWorkspaceChangeGuard } from './useWorkspaceChangeGuard';

function timeLabel(ms: number, t: ReturnType<typeof getTranslation>): string {
  if (!ms) {
    return '';
  }
  const diff = Date.now() - ms;
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) {
    return days === 1 ? t.oneDayAgo : `${days}${t.daysAgo}`;
  }
  if (hours > 0) {
    return `${hours}${t.hoursAgo}`;
  }
  if (minutes > 0) {
    return `${minutes}${t.minutesAgo}`;
  }
  return t.justNow;
}

export function ProjectSwitcherModal({ onClose, browseOnOpen = false }: { onClose: () => void; browseOnOpen?: boolean }) {
  const settings = useAgentStore(state => state.settings);
  const workspacePath = useAgentStore(state => state.workspacePath);
  const t = getTranslation(settings.lang);
  const opening = useRef<AbortController>();
  const [pending, setPending] = useState('');
  const cancel = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>();
  const dismiss = () => {
    opening.current?.abort();
    onClose();
  };
  const { dialogProps, titleId } = useSettingsDialog(dismiss);
  const change = useWorkspaceChangeGuard();
  const current = useRef<HTMLButtonElement>(null);
  const browse = useRef<HTMLButtonElement>(null);
  const reordered = useRef<HTMLButtonElement>();
  const choosing = useRef(false);
  const sorted = sortRecentWorkspaces(settings.recentWorkspaces);

  useLayoutEffect(() => {
    (current.current ?? browse.current)?.focus();
    if (browseOnOpen) browse.current?.click();
    return () => opening.current?.abort();
  }, [browseOnOpen]);

  useLayoutEffect(() => {
    if (!pending) {
      retry.current?.focus();
      retry.current = undefined;
    } else if (workspacePath === pending && !opening.current?.signal.aborted) {
      // The history is committed. Background configuration no longer needs a modal.
      opening.current?.abort();
      onClose();
    } else {
      cancel.current?.focus();
    }
  }, [pending, workspacePath, onClose]);

  useLayoutEffect(() => {
    const button = reordered.current;
    reordered.current = undefined;
    if (!button?.isConnected || (document.activeElement !== button && document.activeElement !== document.body)) return;
    button.focus({ preventScroll: true });
    button.closest('[data-project-row]')?.scrollIntoView?.({ block: 'nearest' });
  }, [settings.recentWorkspaces]);

  const handleOpenWorkspace = async (path: string, trigger: HTMLButtonElement) => {
    if (opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    setPending(path);
    try {
      await useAgentStore.getState().openWorkspace(path, { signal: controller.signal });
      if (!controller.signal.aborted) dismiss();
    } catch (e) {
      if (controller.signal.aborted) return;
      opening.current = undefined;
      retry.current = trigger;
      setPending('');
      // N12：打开失败（路径失效/被移动等）不再静默——当前工作区保持原样
      // （openWorkspace 先加载后切换），明确提示用户该条目可能已失效。
      const detail = e instanceof Error ? e.message : String(e);
      toast.error(t.projectOpenFailed.replace('{reason}', () => detail));
    }
  };

  const editRecent = async (change: RecentWorkspaceEdit, trigger: HTMLButtonElement) => {
    if (!useAgentStore.getState()._settingsPersistable) {
      toast.error(settingsUnavailableMessage(settings.lang));
      return;
    }
    try {
      const recentWorkspaces = await updateRecentWorkspaces(
        () => useAgentStore.getState().settings.recentWorkspaces, change,
      );
      if (document.activeElement === trigger) {
        if (change.kind === 'remove') {
          const rows = Array.from(dialogProps.ref.current?.querySelectorAll<HTMLButtonElement>('[data-project-path]') ?? []);
          const index = rows.findIndex(row => row.dataset.projectPath === change.path);
          (rows[index + 1] ?? rows[index - 1] ?? browse.current)?.focus();
        } else {
          reordered.current = trigger;
        }
      }
      useAgentStore.setState(s => ({ settings: { ...s.settings, recentWorkspaces } }));
    } catch (error) {
      toast.error(recentWorkspaceError(settings.lang, change.path, error));
    }
  };

  const handleChooseFolder = async () => {
    if (choosing.current || opening.current) return;
    choosing.current = true;
    const revision = getWorkspaceSelectionRevision();
    const active = () => dialogProps.ref.current && revision === getWorkspaceSelectionRevision();
    try {
      const selected = await open({ directory: true, multiple: false, title: t.projectFolder });
      if (!active() || !browse.current) return;
      const trigger = browse.current;
      if (typeof selected === 'string' && selected.trim()) {
        change.request(selected, current => void handleOpenWorkspace(current ?? selected, trigger));
      } else if (browseOnOpen) dismiss();
    } catch (error) {
      if (active()) toast.error(`${t.openFolderFailed} · ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      choosing.current = false;
    }
  };

  const handleCloseWorkspace = () => {
    if (!workspacePath) return;
    onClose();
    useAgentStore.getState().closeWorkspace();
  };

  return (
    <div className="fixed inset-0 z-50 flex select-none items-center justify-center bg-overlay backdrop-blur-sm animate-fade-in">
      <div {...dialogProps} className="flex max-h-[94vh] w-[min(92vw,520px)] flex-col overflow-hidden rounded-3xl border border-line bg-raised shadow-2xl">
        <div className="flex shrink-0 items-start justify-between border-b border-line px-7 py-5 [@media(max-height:540px)]:py-2">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold text-fg">{t.recentProjects}</h2>
            {pending
              ? <p role="status" title={pending} className="mt-1 truncate text-sm text-fg">{t.loadingProject} {pending}</p>
              : <p className="mt-1 text-sm text-fg-muted">{t.recentProjectsDesc}</p>}
          </div>
          <button
            ref={cancel}
            onClick={dismiss}
            title={t.cancel}
            aria-label={t.cancel}
            className="text-2xl leading-none text-fg-muted hover:text-fg-soft"
          >
            ×
          </button>
        </div>

        <div className="min-h-0 max-h-[56vh] overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable px-5 py-4">
          {sorted.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm text-fg-muted">{t.noRecentProjects}</p>
            </div>
          ) : (
            <div className="space-y-1.5">
              {sorted.map((entry, index) => {
                const pathId = `${titleId}-path-${index}`;
                const isActive = !!workspacePath && workspacePathKey(entry.path) === workspacePathKey(workspacePath);
                return (
                  <div
                    key={entry.path}
                    data-project-row
                    className={`group flex items-center gap-3 rounded-xl px-4 py-3 transition-colors
                      ${isActive
                        ? 'border border-accent-soft bg-accent-soft'
                        : 'border border-transparent hover:bg-base'
                      }`}
                  >
                    <button
                      ref={isActive ? current : undefined}
                      aria-current={isActive || undefined}
                      data-project-path={entry.path}
                      title={entry.path}
                      disabled={!!pending}
                      onClick={e => {
                        const trigger = e.currentTarget;
                        change.request(entry.path, current => void handleOpenWorkspace(current ?? entry.path, trigger));
                      }}
                      className="flex-1 min-w-0 text-left"
                    >
                      <div className="flex items-center gap-2">
                        <span className={`text-sm font-medium truncate ${isActive ? 'text-accent-text' : 'text-fg'}`}>
                          {entry.name}
                        </span>
                        {entry.pinned && (
                          <span className="flex-shrink-0 text-[10px] leading-none text-warn">◆</span>
                        )}
                      </div>
                      <p id={pathId} className="mt-0.5 truncate text-xs text-fg-dim">{entry.path}</p>
                      <p className="mt-0.5 text-[10px] text-fg-dim">
                        {entry.pinned ? t.pinned : ''}
                        {entry.pinned && entry.lastOpenedAt ? ' · ' : ''}
                        {entry.lastOpenedAt ? timeLabel(entry.lastOpenedAt, t) : ''}
                      </p>
                    </button>
                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity">
                      <button
                        aria-label={`${entry.pinned ? t.unpinProject : t.pinProject} · ${entry.name}`}
                        aria-describedby={pathId}
                        disabled={!!pending}
                        onClick={e => void editRecent({ kind: 'pin', path: entry.path, pinned: !entry.pinned }, e.currentTarget)}
                        title={entry.pinned ? t.unpinProject : t.pinProject}
                        className={`rounded-lg p-1.5 text-xs transition-colors ${
                          entry.pinned
                            ? 'text-warn hover:bg-warn-bg'
                            : 'text-fg-dim hover:text-fg-soft hover:bg-control'
                        }`}
                      >
                        {entry.pinned ? '◆' : '◇'}
                      </button>
                      <button
                        onClick={e => void editRecent({ kind: 'remove', path: entry.path }, e.currentTarget)}
                        disabled={!!pending}
                        title={t.removeFromList}
                        aria-label={`${t.removeFromList} · ${entry.name}`}
                        aria-describedby={pathId}
                        className="rounded-lg p-1.5 text-xs text-fg-dim hover:text-danger hover:bg-danger-bg transition-colors"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-2 border-t border-line bg-base px-6 py-4 [@media(max-height:540px)]:flex-row [@media(max-height:540px)]:py-2">
          <button
            onClick={() => change.request(null, handleCloseWorkspace)}
            disabled={!workspacePath || !!pending}
            title={t.closeProjectTip}
            className="w-full rounded-xl border border-line px-4 py-2.5 text-sm font-medium text-fg-soft transition-colors hover:border-line-strong hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t.closeProject}
          </button>
          <button
            ref={browse}
            disabled={!!pending}
            onClick={() => void handleChooseFolder()}
            className="w-full rounded-xl border border-dashed border-accent-soft px-4 py-2.5 text-sm font-medium text-accent-text transition-colors hover:border-accent hover:bg-accent-soft"
          >
            {t.openOtherFolder}
          </button>
        </div>
      </div>
      {change.dialog}
    </div>
  );
}
