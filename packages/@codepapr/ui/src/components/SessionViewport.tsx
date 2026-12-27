import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { SessionMeta } from '../store/agentStore';

interface Props {
  sessions: SessionMeta[];
  activeId: string | null;
  label: string;
  children: (session: SessionMeta) => ReactNode;
}

// 1rem line, 0.75rem button padding, 0.25rem gap and a 1px border on both sides.
const offset = (rows: number) => `calc((2rem + 2px) * ${rows})`;
const BUFFER = 6;
const WINDOW_THRESHOLD = 36;

export function SessionViewport({ sessions, activeId, label, children }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const positions = useMemo(() => new Map(sessions.map((s, index) => [s.id, index])), [sessions]);
  const selected = activeId ? positions.get(activeId) : undefined;
  const [focused, setFocused] = useState<string | null>(null);
  const cursor = focused ? positions.get(focused) : undefined;
  const [range, setRange] = useState(() => ({ first: Math.max(0, (selected ?? 0) - 13), count: 14 }));
  const previous = useRef<{ sessions: SessionMeta[]; activeId: string | null; selected?: number }>();
  const selectionVisible = useRef(false);
  const lastFocus = useRef(0);
  const pendingAction = useRef<number>();

  const geometry = useCallback(() => {
    const view = viewport.current!;
    const step = list.current!.offsetHeight / sessions.length || 34;
    return { view, step, top: view.scrollTop - list.current!.offsetTop, height: view.clientHeight || 476 };
  }, [sessions.length]);

  const measure = useCallback(() => {
    if (!viewport.current || !list.current) return;
    const { top, step, height } = geometry();
    const current = previous.current?.selected;
    selectionVisible.current = current !== undefined && current * step >= top - 1 && (current + 1) * step <= top + height + 1;
    if (sessions.length <= WINDOW_THRESHOLD) return;
    const first = Math.max(0, Math.floor(top / step));
    const count = Math.ceil(height / step) + 1;
    setRange(old => old.first === first && old.count === count ? old : { first, count });
  }, [geometry, sessions.length]);

  const reveal = useCallback((index: number) => {
    const { view, top, step, height } = geometry();
    if (index * step < top) view.scrollTop = index * step;
    else if ((index + 1) * step > top + height) view.scrollTop += (index + 1) * step - top - height;
    measure();
  }, [geometry, measure]);

  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { sessions, activeId, selected };
    const { view, top, step, height } = geometry();
    const wasVisible = old?.selected !== undefined && old.selected * step < top + height && (old.selected + 1) * step > top;
    if (selected !== undefined && (old?.activeId !== activeId || old?.selected === undefined ||
      (old.selected !== selected && wasVisible))) {
      reveal(selected);
    } else {
      // A background turn can move to the top while the user is reading older rows.
      if (old && old.sessions !== sessions && top > 0) {
        const first = Math.floor(top / step);
        const next = positions.get(old.sessions[first]?.id);
        if (next !== undefined && next !== first) view.scrollTop += (next - first) * step;
      }
      measure();
    }
  }, [activeId, selected, sessions, positions, geometry, measure, reveal]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!viewport.current || !list.current) return;
      const current = previous.current?.selected;
      if (current !== undefined && selectionVisible.current) reveal(current);
      else measure();
    });
    observer.observe(viewport.current!);
    observer.observe(list.current!);
    return () => observer.disconnect();
  }, [measure, reveal]);

  const button = useCallback((index: number, action: number) =>
    list.current?.querySelector(`[data-session-row="${index}"]`)?.querySelectorAll('button')[action], []);
  useLayoutEffect(() => {
    const action = pendingAction.current;
    pendingAction.current = undefined;
    if (cursor !== undefined) {
      lastFocus.current = cursor;
      if (action !== undefined) button(cursor, action)?.focus({ preventScroll: true });
    } else if (focused) {
      setFocused(null);
      // After removal focus a neighbouring title, never a second destructive action.
      if (document.activeElement === document.body) {
        const { top, step, height } = geometry();
        const nearest = Math.max(Math.ceil(top / step), Math.min(lastFocus.current, Math.floor((top + height) / step) - 1));
        const index = Math.min(sessions.length - 1, Math.max(0, nearest));
        (button(index, 0) ?? viewport.current)?.focus({ preventScroll: true });
      }
    }
  }, [button, focused, cursor, geometry, sessions.length]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!(event.target instanceof HTMLButtonElement) || event.altKey || event.ctrlKey || event.metaKey ||
        event.nativeEvent.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
    const index = Number(event.target.closest<HTMLElement>('[data-session-row]')?.dataset.sessionRow);
    const action = event.target.hasAttribute('aria-describedby') ? 1 : 0;
    let next: number;
    let target = 0;
    switch (event.key) {
      case 'Home': next = 0; break;
      case 'End': next = sessions.length - 1; break;
      case 'ArrowDown': next = index + 1; break;
      case 'ArrowUp': next = index - 1; break;
      case 'Tab':
        // Keep native Tab order, bridging only an unmounted neighbour.
        if (event.shiftKey ? action : !action) return;
        next = index + (event.shiftKey ? -1 : 1);
        target = event.shiftKey ? 1 : 0;
        if (button(next, target)) return;
        break;
      default: return;
    }
    const session = sessions[next];
    if (!session) return;
    event.preventDefault();
    reveal(next);
    const destination = button(next, target);
    if (destination) destination.focus({ preventScroll: true });
    else {
      pendingAction.current = target;
      setFocused(session.id);
    }
  };

  const windowed = sessions.length > WINDOW_THRESHOLD;
  const first = windowed ? Math.max(0, Math.min(range.first, sessions.length - range.count) - BUFFER) : 0;
  const end = windowed ? Math.min(sessions.length, range.first + range.count + BUFFER) : sessions.length;
  const indexes = new Set<number>();
  for (let i = first; i < end; i++) indexes.add(i);
  if (selected !== undefined) indexes.add(selected);
  if (cursor !== undefined) indexes.add(cursor);

  return (
    <div ref={viewport} role="list" aria-label={label} tabIndex={-1} onScroll={measure} onKeyDown={onKeyDown}
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain scrollbar-thin scrollbar-stable px-3 pt-2 pb-2 [overflow-anchor:none]">
      <div ref={list} className={windowed ? 'relative' : 'space-y-1 pb-1'}
        style={windowed ? { height: offset(sessions.length) } : undefined}>
        {[...indexes].sort((a, b) => a - b).map(index => (
          <div key={sessions[index].id} data-session-row={index} role="listitem"
            aria-posinset={index + 1} aria-setsize={sessions.length}
            onFocus={() => { lastFocus.current = index; setFocused(sessions[index].id); }}
            className={windowed ? 'absolute inset-x-0' : undefined} style={windowed ? { top: offset(index) } : undefined}>
            {children(sessions[index])}
          </div>
        ))}
      </div>
    </div>
  );
}
