import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { acceptBrowserPageEvent, type BrowserPageSession } from '../store/browserViewStore';

/** 原生 WebView 不受 CSS z-index 约束，导航完成时必须读取此刻的遮挡状态。 */
export function useEmbeddedBrowserLayer(workspacePath: string, blocked: boolean) {
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const blockedRef = useRef(blocked);

  const syncBounds = useCallback(async () => {
    const rect = placeholderRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0 || blockedRef.current) return;
    await invoke('embedded_browser_set_bounds', {
      workspacePath, x: rect.left, y: rect.top, width: rect.width, height: rect.height,
    }).catch(() => undefined);
  }, [workspacePath]);

  const ensureVisible = useCallback(async () => {
    if (!placeholderRef.current) return;
    if (blockedRef.current) {
      await invoke('embedded_browser_hide', { workspacePath }).catch(() => undefined);
      return;
    }
    // 导航可能重建默认隐藏的会话。先定位再显示，避免闪到其它面板上方。
    await syncBounds();
    if (!placeholderRef.current || blockedRef.current) return;
    await invoke('embedded_browser_show', { workspacePath });
  }, [syncBounds, workspacePath]);

  useLayoutEffect(() => {
    blockedRef.current = blocked;
    // 初次挂载可能还没有创建浏览器会话。
    void ensureVisible().catch(() => undefined);
  }, [blocked, ensureVisible]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<Omit<BrowserPageSession, 'startedAt'>>('embedded-browser://state-changed', ({ payload }) => {
      if (disposed || !placeholderRef.current || payload.workspacePath !== workspacePath) return;
      acceptBrowserPageEvent({
        workspacePath, title: payload.title, url: payload.url, startedAt: Date.now(),
      });
    }).then(fn => {
      if (disposed) fn();
      else unlisten = fn;
    }).catch(() => undefined);

    const onResize = () => void syncBounds();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('scroll', onResize);
    const observer = new ResizeObserver(onResize);
    if (placeholderRef.current) observer.observe(placeholderRef.current);

    return () => {
      disposed = true;
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('scroll', onResize);
      observer.disconnect();
      unlisten?.();
      void invoke('embedded_browser_hide', { workspacePath }).catch(() => undefined);
    };
  }, [workspacePath, syncBounds]);

  return { placeholderRef, ensureVisible };
}
