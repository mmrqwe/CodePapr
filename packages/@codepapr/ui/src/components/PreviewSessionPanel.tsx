import { errorMessage } from '@codepapr/common';
import { useCallback, useEffect, useRef, useState } from 'react';
import { usePreviewStore } from '../store/previewStore';
import { useAppRuntimeStore } from '../store/appRuntimeStore';
import { getTranslation } from '../utils/i18n';
import type { Lang } from '../utils/i18n';
import { APP_IFRAME_SANDBOX, PREVIEW_IFRAME_SANDBOX } from '../papr/appIframe';
import { findPreviewOwner } from '../utils/loopbackPreview';
import { closeBrowserPreview } from '../utils/closeBrowserPreview';

interface PreviewSessionPanelProps {
  workspacePath: string;
  lang?: Lang;
}

export function PreviewSessionPanel({ workspacePath, lang }: PreviewSessionPanelProps) {
  const t = getTranslation(lang);
  const activePreviewSession = usePreviewStore((state) => state.activePreviewSession);
  const closePreviewSession = usePreviewStore((state) => state.closePreviewSession);
  const reloadPreviewSession = usePreviewStore((state) => state.reloadPreviewSession);
  const [frameKey, setFrameKey] = useState(0);
  const [error, setError] = useState('');
  const [isStopping, setIsStopping] = useState(false);

  const activePreview =
    activePreviewSession && activePreviewSession.workspacePath === workspacePath
      ? activePreviewSession
      : null;

  const apps = useAppRuntimeStore((state) => state.apps);
  const isAppBackend = Boolean(activePreview && findPreviewOwner(apps, {
    pid: activePreview.pid, appDir: activePreview.appDir, previewUrl: activePreview.url,
  }));

  useEffect(() => {
    if (activePreviewSession && activePreviewSession.workspacePath !== workspacePath) {
      closePreviewSession();
    }
  }, [activePreviewSession, closePreviewSession, workspacePath]);

  // 会话切换（openedAt/pid/url 变化）时用 key 重挂 iframe 以强制重新加载。
  // 首次挂载必须跳过：iframe 的 src 已在 JSX 中设置，mount 即开始加载，
  // 若再 bump key 会先卸载刚挂载的 iframe 再重挂同 URL，导致双重加载。
  const isFirstPreviewRender = useRef(true);
  useEffect(() => {
    if (isFirstPreviewRender.current) {
      isFirstPreviewRender.current = false;
      return;
    }
    setFrameKey((value) => value + 1);
    setError('');
    setIsStopping(false);
  }, [activePreview]);

  const reloadPreview = useCallback(() => {
    setError('');
    reloadPreviewSession();
  }, [reloadPreviewSession]);

  const closeAndStopPreview = useCallback(async () => {
    if (!activePreview) {
      closePreviewSession();
      return;
    }

    setIsStopping(true);
    setError('');
    const current = () => usePreviewStore.getState().activePreviewSession === activePreview;
    try {
      await closeBrowserPreview(workspacePath, true, 'preview-session-panel-close', lang);
    } catch (err) {
      if (current()) setError(errorMessage(err));
    } finally {
      if (current()) setIsStopping(false);
    }
  }, [activePreview, closePreviewSession, lang, workspacePath]);

  if (!activePreview) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-dim">
        {t.previewSessionEmpty}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-base px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-semibold text-fg">{activePreview.title}</div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-fg-muted">
            <span>{t.previewSessionUrl}: {activePreview.url}</span>
            <span>{t.previewSessionPid}: {activePreview.pid ?? t.previewSessionUnlinkedPid}</span>
          </div>
          <div className="mt-1 text-[10px] text-fg-dim">{t.previewSessionHint}</div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={reloadPreview}
            className="rounded-md border border-line px-2 py-1 text-[10px] font-medium text-fg-soft transition-colors
                       hover:border-accent-soft hover:text-fg"
          >
            {t.previewSessionReload}
          </button>
          <button
            type="button"
            onClick={() => void closeAndStopPreview()}
            disabled={isStopping}
            className="rounded-md border border-danger-bg px-2 py-1 text-[10px] font-medium text-danger transition-colors
                       hover:border-danger-bg hover:text-danger disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isStopping ? t.previewSessionClosing : t.previewSessionClose}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-danger-bg bg-danger-bg px-3 py-2 text-xs leading-relaxed text-danger">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-line bg-base">
        <iframe
          key={frameKey}
          src={activePreview.url}
          title={activePreview.title}
          // 非 app 后端的任意 URL（agent 指定）必须沙箱化；app 后端需要
          // 同源脚本 + 表单/弹窗能力。allow-downloads 缺了会让导出/保存静默失败。
          sandbox={isAppBackend ? APP_IFRAME_SANDBOX : PREVIEW_IFRAME_SANDBOX}
          className="h-full w-full bg-white"
          onError={() => setError(t.previewSessionLoadFailed)}
        />
      </div>
    </div>
  );
}
