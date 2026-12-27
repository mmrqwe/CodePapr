import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useAgentStore } from '../../store/agentStore';
import { isScrollContainerNearBottom, preferredScrollBehavior, scrollContainerToBottom } from '../../utils/chatScroll';
import {
  clampWindow, computeInitialWindow, computeWindowForJump,
  slideWindowDown, slideWindowUp, windowAroundRound, type RoundWindow,
} from '../../utils/messageWindow';
import {
  locateViewport, measureWindow, observeMessageHeights, restoreAnchor, type Anchor,
} from './chatGeometry';
import type { buildChatPresentation } from './useChatPresentation';
import { findChatMessage } from './utils';

export interface ViewportOptions {
  presentation: ReturnType<typeof buildChatPresentation>;
  batch: number;
  sessionMessagesLoading: boolean;
  isActiveLoading: boolean;
  follow: MutableRefObject<boolean>;
}

function sameRange(a: RoundWindow, b: RoundWindow) {
  return a.lo === b.lo && a.hi === b.hi;
}

/** Mounted once per workspace and session. A jump or deliberate scroll
 *  detaches the reader until they scroll back or choose Jump to latest. */
export function useChatViewport({
  presentation, batch, sessionMessagesLoading, isActiveLoading, follow,
}: ViewportOptions) {
  const { renderMessages, roundStarts, foldedSummaryByMessageId, streamingMessage } = presentation;
  const total = roundStarts.length;
  const container = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const [requested, setRequested] = useState(() => computeInitialWindow(total, batch));
  const range = useMemo(() => clampWindow(requested, total, batch), [requested, total, batch]);
  const view = useMemo(
    () => measureWindow(renderMessages, roundStarts, range, heights.current),
    [renderMessages, roundStarts, range]
  );
  const [current, setCurrent] = useState(total || 1);
  const [detached, setDetached] = useState(false);
  const latest = useRef(view);
  const streaming = useRef(false);
  const pending = useRef<string | null>(null);
  const target = useRef<number | null>(null);
  const anchor = useRef<Anchor | undefined>(undefined);
  const scrollFrame = useRef(0);
  const initialFrame = useRef(0);
  const prevBatch = useRef(batch);

  const setFollow = useCallback((value: boolean) => {
    follow.current = value;
    setDetached(!value);
    if (value) anchor.current = undefined;
  }, [follow]);

  const goToLatest = useCallback(() => {
    setFollow(true);
    target.current = null;
    pending.current = null;
    const count = latest.current.starts.length;
    const next = computeInitialWindow(count, prevBatch.current);
    setRequested((prev) => sameRange(next, prev) ? prev : next);
    if (container.current) scrollContainerToBottom(container.current, 'auto');
    setCurrent(count || 1);
  }, [setFollow]);

  const locate = useCallback((moveWindow: boolean) => {
    const el = container.current;
    const { starts, range } = latest.current;
    if (!el || !starts.length || pending.current) return;
    const { round, nearTop, nearBottom, anchor: point } = locateViewport(el, latest.current);
    setCurrent(round + 1);
    if (!moveWindow || target.current !== null) return;
    anchor.current = follow.current ? undefined : point;
    if (round >= range.lo && round < range.hi
      && !(nearTop && range.lo > 0) && !(nearBottom && range.hi < starts.length)) return;
    const next = windowAroundRound(round, starts.length, batch);
    if (!sameRange(next, range)) setRequested(next);
  }, [batch, follow]);

  const onScroll = useCallback(() => {
    const el = container.current;
    if (!el) return;
    cancelAnimationFrame(initialFrame.current);
    const near = isScrollContainerNearBottom(el);
    const goal = target.current;
    const automatic = goal !== null;
    if (automatic && (near || Math.abs(el.scrollTop - goal) <= 2)) target.current = null;
    if (!automatic || (near && el.scrollHeight > el.clientHeight)) setFollow(near);
    if (scrollFrame.current) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = 0;
      locate(!automatic);
    });
  }, [locate, setFollow]);

  const onIntent = useCallback(() => {
    cancelAnimationFrame(initialFrame.current);
    target.current = null;
    pending.current = null;
  }, []);

  const slide = useCallback((direction: 'up' | 'down') => {
    const { range, starts } = latest.current;
    const step = direction === 'up' ? slideWindowUp : slideWindowDown;
    const next = step(range, starts.length, batch, Math.ceil(batch / 2));
    if (sameRange(next, range)) return;
    onIntent();
    setFollow(false);
    if (container.current) anchor.current = locateViewport(container.current, latest.current).anchor;
    setRequested(next);
  }, [batch, setFollow, onIntent]);

  const jump = useCallback((id: string) => {
    const messageId = foldedSummaryByMessageId.get(id) ?? id;
    const index = renderMessages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    setFollow(false);
    anchor.current = undefined;
    const { start, end, starts } = latest.current;
    if (index < start || index >= end) {
      pending.current = messageId;
      setRequested(computeWindowForJump(renderMessages, index, batch, starts));
      return;
    }
    pending.current = null;
    const el = container.current;
    const item = findChatMessage(el, messageId);
    if (el && item) {
      target.current = Math.max(0, item.offsetTop - 80);
      el.scrollTo({ top: target.current, behavior: preferredScrollBehavior() });
    }
  }, [batch, foldedSummaryByMessageId, renderMessages, setFollow]);

  useLayoutEffect(() => {
    latest.current = view;
    streaming.current = Boolean(streamingMessage);
    const el = container.current;
    if (!el || sessionMessagesLoading) return;
    if (pending.current) {
      const item = findChatMessage(el, pending.current);
      if (item) {
        pending.current = null;
        target.current = Math.max(0, item.offsetTop - 80);
        el.scrollTop = target.current;
      }
    } else if (!follow.current) restoreAnchor(el, anchor.current);
    locate(false);
  }, [view, streamingMessage, sessionMessagesLoading, follow, locate]);

  useLayoutEffect(() => {
    const resized = prevBatch.current !== batch;
    prevBatch.current = batch;
    if (sessionMessagesLoading || pending.current) return;
    if (follow.current || latest.current.range.hi > total) goToLatest();
    else if (resized && container.current) {
      const { round, anchor: point } = locateViewport(container.current, latest.current);
      anchor.current = point;
      setRequested(windowAroundRound(round, total, batch));
    }
  }, [total, batch, sessionMessagesLoading, goToLatest, follow]);

  useLayoutEffect(() => {
    if (isActiveLoading) goToLatest();
  }, [isActiveLoading, goToLatest]);

  useLayoutEffect(() => {
    if (sessionMessagesLoading) return;
    goToLatest();
    // A second pass accounts for WebView layout after mounting a large history.
    // A jump requested in the meantime must take precedence.
    initialFrame.current = requestAnimationFrame(() => {
      if (container.current && follow.current) scrollContainerToBottom(container.current, 'auto');
    });
    return () => cancelAnimationFrame(initialFrame.current);
  }, [sessionMessagesLoading, follow, goToLatest]);

  const request = useAgentStore((s) => s._pendingChatJump);
  useLayoutEffect(() => {
    if (!request) return;
    const state = useAgentStore.getState();
    if (state._pendingChatJump !== request) return;
    if (request.sessionId === state.activeSessionId && request.workspacePath === state.workspacePath) {
      if (sessionMessagesLoading) return;
      jump(request.messageId);
    }
    useAgentStore.setState({ _pendingChatJump: null });
  }, [request, sessionMessagesLoading, jump]);

  const observer = useRef<ReturnType<typeof observeMessageHeights> | null>(null);
  useLayoutEffect(() => {
    const el = container.current;
    const inner = content.current;
    if (!el || !inner || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const onResize = () => {
      if (!follow.current) {
        restoreAnchor(el, anchor.current);
        return;
      }
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (follow.current && el.isConnected) {
          const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
          if (distance > 1) {
            target.current = el.scrollHeight - el.clientHeight;
            scrollContainerToBottom(el, streaming.current || distance > el.clientHeight ? 'auto' : 'smooth');
          }
        }
      });
    };
    const resize = new ResizeObserver(onResize);
    resize.observe(inner);
    resize.observe(el);
    const items = observeMessageHeights(inner, heights.current, onResize);
    observer.current = items;
    const onEnd = () => { target.current = null; };
    el.addEventListener('scrollend', onEnd);
    return () => {
      el.removeEventListener('scrollend', onEnd);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(scrollFrame.current);
      resize.disconnect();
      items.disconnect();
      observer.current = null;
    };
  }, [follow]);

  useLayoutEffect(() => { observer.current?.sync(); }, [view, sessionMessagesLoading]);

  return { container, content, view, onScroll, onIntent, slide, jump, goToLatest, current, detached };
}
