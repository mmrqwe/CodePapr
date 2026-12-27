import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/** Keep the inline popup next in keyboard order. Its fixed position clears the split panes. */
export function useSearchPopup(visible: boolean, setOpen: (open: boolean) => void) {
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);

  useLayoutEffect(() => {
    if (!visible) return;
    const update = (event?: Event) => {
      if (event?.target instanceof Node && panel.current?.contains(event.target)) return;
      if (input.current) setTop(input.current.getBoundingClientRect().bottom + 4);
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('mousedown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('mousedown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [visible, setOpen]);

  return {
    root, input, panel,
    style: { top, maxHeight: `min(440px, calc(100vh - ${top + 8}px))` },
  };
}
