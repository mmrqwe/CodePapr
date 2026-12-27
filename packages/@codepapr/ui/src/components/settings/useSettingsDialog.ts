import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';

/** Keep Tab and Escape in the active settings layer. Restore the opener on close. */
export function useSettingsDialog(close: () => void, open = true) {
  const ref = useRef<HTMLDivElement>(null);
  const returnTarget = useRef<Element | null>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    // A fullscreen dialog hides its opener. StrictMode may replay this effect
    // with focus still on the dialog's close button after the first cleanup.
    if (!dialog.contains(document.activeElement)) returnTarget.current = document.activeElement;
    const opener = returnTarget.current;
    const target = dialog.querySelector<HTMLElement>('[data-dialog-focus]')
      ?? dialog.querySelector<HTMLElement>('[aria-pressed="true"]') ?? dialog;
    target.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected &&
        (dialog.contains(document.activeElement) || document.activeElement === document.body)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open]);

  // Deleting the row that opened a confirmation can detach the opener *after*
  // layout cleanup. Recover keyboard access only in the same surviving panel.
  useEffect(() => {
    if (!open) return;
    const parent = ref.current?.parentElement?.closest<HTMLElement>('[aria-modal="true"]');
    const opener = returnTarget.current;
    if (!parent || !(opener instanceof HTMLElement) || !parent.contains(opener)) return;
    const panel = opener.closest('fieldset, [role="tabpanel"]');
    return () => {
      if (!parent.isConnected || panel?.isConnected === false || parent.querySelector('[aria-modal="true"]')) return;
      if (document.activeElement !== document.body && document.activeElement !== opener) return;
      if (opener.isConnected && !opener.matches(':disabled')) return;
      const target = parent.querySelector<HTMLElement>('button[aria-current="true"]:not(:disabled)')
        ?? parent.querySelector<HTMLElement>('button[aria-pressed="true"]:not(:disabled)') ?? parent;
      target.focus({ preventScroll: true });
    };
  }, [open]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const dialog = event.currentTarget;
    if (!open || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== 'Tab' && event.key !== 'Escape') return;
    if (dialog.querySelector('[aria-modal="true"], .fixed.inset-0')) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      // The previous layer restores focus here before the key is released.
      if (!event.repeat) close();
      return;
    }
    const laidOut = dialog.getClientRects().length > 0;
    const controls = Array.from(dialog.querySelectorAll<HTMLElement>(
      ':is(button, input, select, textarea, a[href], [tabindex]):not(:disabled):not([type="hidden"])',
    )).filter((element) => element.tabIndex >= 0 && !element.closest('[hidden], [aria-hidden="true"]')
      && (laidOut ? element.getClientRects().length > 0 : !element.closest('.hidden')));
    const first = controls[0];
    const last = controls.at(-1);
    if (!first || event.target === dialog || event.target === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  };

  return { titleId, dialogProps: { ref, tabIndex: -1, role: 'dialog', 'aria-modal': true, 'aria-labelledby': titleId, onKeyDown } };
}
