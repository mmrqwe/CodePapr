import { errorMessage } from '@codepapr/common';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { beginBrowserPageRequest, closeBrowserPage, useBrowserViewStore } from '../store/browserViewStore';
import { useEmbeddedBrowserLayer } from './useEmbeddedBrowserLayer';
import { getTranslation } from '../utils/i18n';
import type { Lang } from '../utils/i18n';

interface EmbeddedBrowserPanelProps {
  workspacePath: string;
  lang?: Lang;
  /** 其他 HTML 弹层盖住面板时隐藏原生 WebView（它不受 CSS z-index 约束）。 */
  nativeLayerBlocked?: boolean;
}

/** N19：无 scheme 的地址默认补全协议。环回地址（localhost/127.x/[::1]）
 *  一律默认 http——本地 dev server 都是 http，强升 https 会导致导航失败
 *  且完全静默。其余地址保持 https 默认。 */
export function normalizeEmbeddedBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    return trimmed;
  }
  const isLoopback =
    /^(localhost|127(\.\d{1,3}){3}|\[::1\]|\[::\])(:\d+)?([/?#]|$)/i.test(trimmed);
  return `${isLoopback ? 'http' : 'https'}://${trimmed}`;
}

export function EmbeddedBrowserPanel(props: EmbeddedBrowserPanelProps) {
  return <WorkspaceBrowser key={props.workspacePath} {...props} />;
}

type Action = 'navigate' | 'close' | 'external';
type PageResult = { url: string; title: string; navigationWarning?: string };

function WorkspaceBrowser({ workspacePath, lang, nativeLayerBlocked = false }: EmbeddedBrowserPanelProps) {
  const t = getTranslation(lang);
  const activeSession = useBrowserViewStore(state =>
    state.pageSession?.workspacePath === workspacePath ? state.pageSession : null);
  const { placeholderRef, ensureVisible } = useEmbeddedBrowserLayer(workspacePath, nativeLayerBlocked);
  const [addressInput, setAddressInput] = useState(activeSession?.url ?? '');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState<Action | null>(null);
  const pending = useRef<{ action: Action } | null>(null);

  useEffect(() => { setAddressInput(activeSession?.url ?? ''); }, [activeSession?.url]);

  // 关闭可以打断在途导航，其它命令结束前不能重复提交。
  const run = async (action: Action, command = '', args: Record<string, string> = {}) => {
    if (pending.current && (action !== 'close' || pending.current.action === 'close')) return;
    const request = { action };
    pending.current = request;
    setBusy(action);
    setActionError('');
    const current = () => placeholderRef.current && pending.current === request;
    try {
      if (action === 'close') {
        const closed = await closeBrowserPage(workspacePath);
        if (current() && closed.current) useBrowserViewStore.getState().closePanel();
      } else if (action === 'external') {
        await invoke(command, { workspacePath, ...args });
      } else {
        const currentPage = beginBrowserPageRequest(workspacePath);
        const result = await invoke<PageResult>(command, { workspacePath, ...args });
        if (!current()) return;
        if (currentPage()) {
          useBrowserViewStore.getState().setPageSession({
            url: result.url, title: result.title, workspacePath, startedAt: Date.now(),
          });
        }
        if (result.navigationWarning) setActionError(result.navigationWarning);
        await ensureVisible();
      }
    } catch (error) {
      if (current()) setActionError(errorMessage(error));
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(null);
      }
    }
  };

  const navigateTo = (rawUrl: string) => {
    const url = normalizeEmbeddedBrowserUrl(rawUrl);
    if (url) void run('navigate', 'embedded_browser_navigate', { url });
  };

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-line bg-base px-3 py-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void run('navigate', 'embedded_browser_history', { direction: 'back' })}
            disabled={!!busy || !activeSession}
            title={t.embeddedBrowserBack}
            className="rounded-md border border-line px-2 py-1 text-xs text-fg-soft transition-colors hover:border-accent-soft hover:text-fg"
          >
            ←
          </button>
          <button
            type="button"
            onClick={() => void run('navigate', 'embedded_browser_history', { direction: 'forward' })}
            disabled={!!busy || !activeSession}
            title={t.embeddedBrowserForward}
            className="rounded-md border border-line px-2 py-1 text-xs text-fg-soft transition-colors hover:border-accent-soft hover:text-fg"
          >
            →
          </button>
          <button
            type="button"
            onClick={() => void run('navigate', 'embedded_browser_reload')}
            disabled={!!busy || !activeSession}
            title={t.embeddedBrowserReload}
            className="rounded-md border border-line px-2 py-1 text-xs text-fg-soft transition-colors hover:border-accent-soft hover:text-fg"
          >
            ⟳
          </button>
        </div>

        <form
          className="min-w-0 flex-1"
          onSubmit={(event) => {
            event.preventDefault();
            void navigateTo(addressInput);
          }}
        >
          <input
            type="text"
            aria-label={t.embeddedBrowserAddressPlaceholder}
            disabled={!!busy}
            value={addressInput}
            onChange={(event) => setAddressInput(event.target.value)}
            placeholder={t.embeddedBrowserAddressPlaceholder}
            className="w-full rounded-md border border-line bg-base px-2 py-1 text-xs text-fg outline-none transition-colors focus:border-accent-soft"
            spellCheck={false}
          />
        </form>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => activeSession && void run('external', 'open_browser_target', { url: activeSession.url })}
            disabled={!!busy || !activeSession?.url}
            title={t.embeddedBrowserOpenExternal}
            className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-soft transition-colors hover:border-accent-soft hover:text-fg"
          >
            {t.embeddedBrowserOpenExternal}
          </button>
          <button
            type="button"
            onClick={() => void run('close')}
            disabled={busy === 'close'}
            className="rounded-md border border-danger-bg px-2 py-1 text-[10px] font-medium text-danger transition-colors hover:border-danger-bg hover:text-danger"
          >
            {t.embeddedBrowserClose}
          </button>
        </div>
      </div>

      {activeSession?.title && (
        <div className="truncate px-1 text-[11px] text-fg-muted">{activeSession.title}</div>
      )}

      {actionError && (
        <div role="alert" className="rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
          {actionError}
        </div>
      )}

      <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-base">
        {busy === 'navigate' && (
          <div className="absolute left-0 top-0 z-10 h-0.5 w-full animate-pulse bg-accent-soft" />
        )}
        <div ref={placeholderRef} className="h-full w-full" />
        {!activeSession && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6 text-center text-xs text-fg-dim">
            {t.embeddedBrowserEmpty}
          </div>
        )}
      </div>
    </div>
  );
}
