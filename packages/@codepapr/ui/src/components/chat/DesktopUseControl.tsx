import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Lang } from '../../store/internals/types';
import { clearDesktopControlLease, desktopModelScope, ownsDesktopControlSession, setDesktopControlLease } from '../../tools/desktopTools';
import { getWorkspaceSelectionRevision, useAgentStore } from '../../store/agentStore';

interface WindowOption {
  id: string;
  title: string;
  app: string;
}

interface Grant {
  leaseId: string;
  title: string;
  app: string;
  durationMs: number;
}

const copy = {
  en: {
    title: 'Computer use', stop: 'Stop computer use', choose: 'Choose a window', allow: 'Allow',
    cancel: 'Cancel', refresh: 'Refresh', loading: 'Loading windows…', empty: 'No eligible windows are open.',
    active: 'Controlling', controlsOnly: 'Computer use with named controls',
  },
  'zh-CN': {
    title: '电脑操作', stop: '停止电脑操作', choose: '选择要操作的窗口', allow: '允许',
    cancel: '取消', refresh: '刷新', loading: '正在查找窗口…', empty: '没有可操作的窗口。',
    active: '正在控制', controlsOnly: '通过控件名称操作电脑',
  },
  'zh-TW': {
    title: '電腦操作', stop: '停止電腦操作', choose: '選擇要操作的視窗', allow: '允許',
    cancel: '取消', refresh: '重新整理', loading: '正在尋找視窗…', empty: '沒有可操作的視窗。',
    active: '正在控制', controlsOnly: '透過控制項名稱操作電腦',
  },
};

const button = 'rounded-lg border border-line px-3 py-1.5 text-sm hover:bg-base disabled:opacity-50';

function revoke(leaseId: string): void {
  void invoke('desktop_revoke', { leaseId }).catch(() => undefined);
}

interface Props {
  workspacePath: string;
  sessionId: string;
  lang?: Lang;
  visionAvailable: boolean;
}

export function DesktopUseControl({ workspacePath, sessionId, lang, visionAvailable }: Props) {
  const t = copy[lang ?? 'zh-CN'];
  const [choosing, setChoosing] = useState(false);
  const [windows, setWindows] = useState<WindowOption[]>([]);
  const [selected, setSelected] = useState('');
  const [grant, setGrant] = useState<Grant>();
  const [loading, setLoading] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const lease = useRef<string>();
  const timer = useRef<number>();
  const cycle = useRef(0);
  const pendingAuthorization = useRef<{ requestId?: string }>();
  const invalidate = useCallback(() => {
    cycle.current++;
    const requestId = pendingAuthorization.current?.requestId;
    pendingAuthorization.current = undefined;
    if (requestId) revoke(requestId);
  }, []);

  const clearLease = useCallback(() => {
    window.clearTimeout(timer.current);
    const leaseId = lease.current;
    lease.current = undefined;
    if (!leaseId) return;
    clearDesktopControlLease(leaseId);
    revoke(leaseId);
  }, []);

  const closeDialog = useCallback(() => {
    invalidate();
    setAuthorizing(false);
    setLoading(false);
    dialog.current?.close();
    setChoosing(false);
  }, [invalidate]);

  useLayoutEffect(() => {
    let revision = getWorkspaceSelectionRevision();
    const unsubscribe = useAgentStore.subscribe((current, previous) => {
      const nextRevision = getWorkspaceSelectionRevision();
      const stopped = current._stopRequestedSeq !== previous._stopRequestedSeq
        && (previous.loadingSessionId ?? previous.activeSessionId) === sessionId;
      const modelChanged = current.settings !== previous.settings
        && desktopModelScope(current.settings) !== desktopModelScope(previous.settings);
      if (revision !== nextRevision || stopped || modelChanged
        || !ownsDesktopControlSession(current, workspacePath, sessionId)) {
        closeDialog();
        clearLease();
        setGrant(undefined);
      }
      revision = nextRevision;
    });
    return () => {
      unsubscribe();
      invalidate();
      clearLease();
    };
  }, [clearLease, closeDialog, invalidate, sessionId, workspacePath]);

  useEffect(() => {
    if (choosing) dialog.current?.showModal();
  }, [choosing]);

  async function refresh() {
    if (pendingAuthorization.current || !ownsDesktopControlSession(useAgentStore.getState(), workspacePath, sessionId)) return;
    const request = ++cycle.current;
    setLoading(true);
    setError('');
    try {
      const options = await invoke<WindowOption[]>('desktop_list');
      if (request !== cycle.current) return;
      setWindows(options);
      setSelected((id) => options.some((option) => option.id === id) ? id : options[0]?.id ?? '');
    } catch (cause) {
      if (request !== cycle.current) return;
      setWindows([]);
      setSelected('');
      setError(String(cause));
    } finally {
      if (request === cycle.current) setLoading(false);
    }
  }

  async function authorize() {
    const owner = useAgentStore.getState();
    if (pendingAuthorization.current || !ownsDesktopControlSession(owner, workspacePath, sessionId)) return;
    const request = ++cycle.current;
    const scope = { workspaceRevision: getWorkspaceSelectionRevision(), modelScope: desktopModelScope(owner.settings) };
    const authorization: { requestId?: string } = {};
    pendingAuthorization.current = authorization;
    const isCurrent = () => {
      const current = useAgentStore.getState();
      return cycle.current === request && pendingAuthorization.current === authorization
        && getWorkspaceSelectionRevision() === scope.workspaceRevision && desktopModelScope(current.settings) === scope.modelScope
        && ownsDesktopControlSession(current, workspacePath, sessionId);
    };
    setAuthorizing(true);
    setError('');
    try {
      const requestId = await invoke<string>('desktop_begin_grant', { windowId: selected });
      authorization.requestId = requestId;
      if (!isCurrent()) {
        revoke(requestId);
        return;
      }
      const next = await invoke<Grant | null>('desktop_grant', { requestId, lang: lang ?? 'zh-CN' });
      if (!isCurrent()) {
        if (next) revoke(next.leaseId);
        return;
      }
      if (!next) return;
      if (next.leaseId !== requestId) {
        revoke(next.leaseId);
        throw new Error('Computer use approval did not match the selected request.');
      }
      pendingAuthorization.current = undefined;
      clearLease();
      lease.current = next.leaseId;
      setDesktopControlLease(next.leaseId, workspacePath, sessionId, scope);
      setGrant(next);
      timer.current = window.setTimeout(() => {
        clearLease();
        setGrant(undefined);
      }, next.durationMs);
      closeDialog();
    } catch (cause) {
      if (isCurrent()) {
        if (authorization.requestId) revoke(authorization.requestId);
        setError(String(cause));
      }
    } finally {
      if (pendingAuthorization.current === authorization) pendingAuthorization.current = undefined;
      if (cycle.current === request) setAuthorizing(false);
    }
  }

  return (
    <>
      <button
        type="button"
        title={grant ? `${t.stop} · ${t.active} ${grant.title || grant.app}` : visionAvailable ? t.title : t.controlsOnly}
        className={`rounded-lg px-2 py-1 text-xs hover:bg-base hover:text-fg ${grant ? 'text-accent-text bg-accent-soft' : 'text-fg-muted'}`}
        onClick={() => {
          if (grant) {
            clearLease();
            setGrant(undefined);
          } else if (ownsDesktopControlSession(useAgentStore.getState(), workspacePath, sessionId)) {
            setChoosing(true);
            void refresh();
          }
        }}
      >
        {grant ? t.stop : t.title}
      </button>
      {choosing && <dialog
        ref={dialog}
        aria-label={t.choose}
        className="m-auto w-11/12 max-w-lg rounded-2xl border border-line bg-raised p-5 text-fg shadow-xl backdrop:bg-overlay"
        onCancel={(event) => { event.preventDefault(); closeDialog(); }}
      >
        <h2 className="mb-4 text-lg font-semibold">{t.choose}</h2>
        {loading ? <p role="status" className="text-sm text-fg-muted">{t.loading}</p>
          : error ? <p role="alert" className="text-sm text-fg">{error}</p>
          : windows.length === 0 ? <p className="text-sm text-fg-muted">{t.empty}</p>
          : (
            <select aria-label={t.choose} value={selected} disabled={authorizing}
              className="w-full rounded-lg border border-line bg-base p-2 text-sm"
              onChange={(event) => setSelected(event.target.value)}>
              {windows.map(({ id, title, app }) => <option key={id} value={id}>{title ? `${title} — ${app}` : app}</option>)}
            </select>
          )}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className={button} disabled={loading || authorizing} onClick={() => void refresh()}>{t.refresh}</button>
          <button type="button" className={button} onClick={closeDialog}>{t.cancel}</button>
          <button type="button" className={`${button} bg-accent-soft text-accent-text`}
            disabled={!selected || loading || authorizing || Boolean(error)} onClick={() => void authorize()}>{t.allow}</button>
        </div>
      </dialog>}
    </>
  );
}
